/**
 * The Python side of a REPL: one process per conversation, started as `python3 -u -c DRIVER <state directory>`.
 *
 * The host talks to it in JSON lines on two extra pipes (fd 3 in, fd 4 out), so that everything a cell or a
 * program it starts writes to stdout or stderr is the cell's output and nothing else. After every cell the
 * variables that can be pickled are saved, each in a file named by its content, so a process started later
 * in the same directory has them again.
 *
 * No backtick and no dollar-brace below: the text is a JavaScript template.
 */
export const DRIVER = String.raw`
import ast, hashlib, json, os, pickle, signal, sys, traceback, types

_dir = sys.argv[1]
_rx = os.fdopen(3, 'r', encoding='utf-8')
_tx = os.fdopen(4, 'w', encoding='utf-8')
os.set_inheritable(3, False)
os.set_inheritable(4, False)
os.dup2(1, 2)
signal.signal(signal.SIGINT, signal.default_int_handler)

def _send(message):
    _tx.write(json.dumps(message) + '\n')
    _tx.flush()

def _recv():
    line = _rx.readline()
    if not line:
        os._exit(0)
    return json.loads(line)

def _meta(value):
    if isinstance(value, (list, tuple)):
        lengths = [len(str(item)) for item in value]
    elif isinstance(value, dict):
        lengths = [len(str(item)) for item in value.values()]
    else:
        lengths = [len(str(value))]
    shown = lengths if len(lengths) <= 100 else lengths[:100] + ['... %d more' % (len(lengths) - 100)]
    return {'type': type(value).__name__, 'total': sum(lengths), 'lengths': shown, 'prefix': str(value)[:200]}

_queries = 0

def _ask(kind, items):
    _send({'type': 'query', 'kind': kind, 'items': items})
    reply = _recv()
    return [r['text'] if r.get('ok') else 'Error: ' + str(r.get('error')) for r in reply['results']]

class ToolResult(str):
    """What a tool gave: the text itself, with is_error, details and, for bash, exit_code and log_path."""
    def __new__(cls, text, is_error=False, details=None):
        self = super().__new__(cls, text)
        self.is_error = is_error
        self.details = details if isinstance(details, dict) else {}
        return self
    @property
    def exit_code(self):
        return self.details.get('exitCode')
    @property
    def log_path(self):
        return self.details.get('logPath')
    def __reduce__(self):
        return (ToolResult, (str(self), self.is_error, self.details))

def _tool(name, args):
    _send({'type': 'tool', 'name': name, 'args': args})
    reply = _recv()
    if not reply.get('ok'):
        raise RuntimeError('%s: %s' % (name, reply.get('error')))
    return ToolResult(reply.get('output') or '', bool(reply.get('isError')), reply.get('details'))

def bash(command, timeout_s=None, description=''):
    """Run a bash command in the working directory; returns its combined stdout+stderr, with .exit_code."""
    args = {'command': str(command), 'description': str(description)}
    if timeout_s is not None:
        args['timeout_s'] = int(timeout_s)
    return _tool('bash', args)

def _function(name):
    def call(**arguments):
        return _tool(name, arguments)
    call.__name__ = name
    call.__doc__ = 'The %s tool; pass its arguments by name.' % name
    return call

def _offer(names):
    """Every tool of the agent is a function of the REPL, unless the model gave the name to something else."""
    for name in names:
        if name == 'bash' or not name.isidentifier():
            continue
        if name not in _HOST:
            _HOST[name] = _function(name)
        _ns.setdefault(name, _HOST[name])

def llm_query(prompt):
    """Give a prompt to a sub-LLM; returns its answer as a string."""
    return _ask('llm', [{'prompt': str(prompt), 'meta': _meta(str(prompt))}])[0]

def llm_query_batched(prompts):
    """Give several prompts to sub-LLMs at once; returns the answers in the same order."""
    prompts = [{'prompt': str(p), 'meta': _meta(str(p))} for p in prompts]
    return _ask('llm', prompts) if prompts else []

def rlm_query(context, query):
    """Give a sub-task to a sub-LLM whose context variable is the given value; returns its answer as a string."""
    global _queries
    _queries += 1
    path = os.path.join(_dir, 'handoff-%d-%d.pkl' % (os.getpid(), _queries))
    try:
        with open(path, 'wb') as f:
            pickle.dump(context, f, protocol=pickle.HIGHEST_PROTOCOL)
    except Exception as error:
        try:
            os.remove(path)
        except OSError:
            pass
        return 'Error: the context cannot be passed to a sub-RLM (%s)' % error
    return _ask('rlm', [{'path': path, 'query': str(query), 'meta': _meta(context),
                         'fallback': str(query) + '\n\nContext:\n' + str(context)}])[0]

_HOST = {'llm_query': llm_query, 'llm_query_batched': llm_query_batched, 'rlm_query': rlm_query, 'bash': bash}
_ns = {'__name__': '__rlm__', '__builtins__': __builtins__}
_ns.update(_HOST)
_manifest = os.path.join(_dir, 'state.json')

def _write(path, data):
    tmp = path + '.tmp'
    with open(tmp, 'wb') as f:
        f.write(data)
    os.replace(tmp, path)

def _save():
    """Returns the names that cannot be kept."""
    variables, modules, lost = {}, {}, []
    for name, value in list(_ns.items()):
        if name.startswith('__') or _HOST.get(name) is value:
            continue
        if isinstance(value, types.ModuleType):
            modules[name] = value.__name__
            continue
        try:
            data = pickle.dumps(value, protocol=pickle.HIGHEST_PROTOCOL)
        except Exception:
            lost.append(name)
            continue
        key = hashlib.blake2b(data, digest_size=16).hexdigest()
        path = os.path.join(_dir, key + '.pkl')
        if not os.path.exists(path):
            _write(path, data)
        variables[name] = key
    _write(_manifest, json.dumps({'variables': variables, 'modules': modules, 'lost': lost}).encode())
    keep = set(variables.values())
    for entry in os.listdir(_dir):
        if entry.endswith('.pkl') and len(entry) == 36 and entry[:-4] not in keep:
            try:
                os.remove(os.path.join(_dir, entry))
            except OSError:
                pass
    return lost

def _start():
    """A new REPL gets its context; one that had a process before gets its saved variables."""
    if os.path.exists(_manifest):
        with open(_manifest, 'rb') as f:
            state = json.loads(f.read())
        lost = list(state.get('lost', []))
        restored = []
        for name, module in state.get('modules', {}).items():
            try:
                _ns[name] = __import__(module, fromlist=['_'])
            except Exception:
                lost.append(name)
        for name, key in state.get('variables', {}).items():
            try:
                with open(os.path.join(_dir, key + '.pkl'), 'rb') as f:
                    _ns[name] = pickle.load(f)
                restored.append(name)
            except Exception:
                lost.append(name)
        return {'type': 'ready', 'fresh': False, 'restored': sorted(restored), 'lost': sorted(lost)}
    pickled, text = os.path.join(_dir, 'context.pkl'), os.path.join(_dir, 'context.txt')
    if os.path.exists(pickled):
        with open(pickled, 'rb') as f:
            _ns['context'] = pickle.load(f)
    elif os.path.exists(text):
        with open(text, 'r', encoding='utf-8', newline='') as f:
            _ns['context'] = f.read()
    _save()
    return {'type': 'ready', 'fresh': True, 'restored': [], 'lost': []}

def _run(code):
    """Runs one cell. A last line that is an expression is shown, as an interactive Python does."""
    try:
        tree = ast.parse(code, '<repl>', 'exec')
        last = None
        if tree.body and isinstance(tree.body[-1], ast.Expr):
            last = ast.Expression(tree.body.pop().value)
        exec(compile(tree, '<repl>', 'exec'), _ns)
        if last is not None:
            value = eval(compile(last, '<repl>', 'eval'), _ns)
            if value is not None:
                print(repr(value))
        return False
    except SystemExit:
        print('SystemExit: the REPL stays open; reply with FINAL(...) or FINAL_VAR(...) to finish.')
        return True
    except BaseException as error:
        trace = error.__traceback__
        while trace is not None and trace.tb_frame.f_code.co_filename != '<repl>':
            trace = trace.tb_next
        traceback.print_exception(type(error), error, trace)
        return True

_send(_start())
while True:
    try:
        command = _recv()
    except KeyboardInterrupt:
        continue
    if command['type'] == 'run':
        _offer(command.get('tools', []))
        failed = _run(command['code'])
        try:
            lost = _save()
        except KeyboardInterrupt:
            lost = []
        sys.stdout.flush()
        os.write(1, command['mark'].encode())
        _send({'type': 'done', 'error': failed, 'lost': lost})
    elif command['type'] == 'set':
        with open(command['path'], 'r', encoding='utf-8', newline='') as f:
            _ns[command['name']] = f.read()
        _save()
        _send({'type': 'value', 'ok': True, 'text': ''})
    elif command['type'] == 'var':
        name = command['name']
        if name in _ns:
            _send({'type': 'value', 'ok': True, 'text': str(_ns[name])})
        else:
            names = sorted(n for n in _ns if not n.startswith('__') and _HOST.get(n) is not _ns[n])
            _send({'type': 'value', 'ok': False, 'names': names})
`;
