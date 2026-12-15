import assert from 'node:assert/strict';
import test from 'node:test';
import manifest from './package.json' with { type: 'json' };

import {
  HewSandboxClient,
  createHewSandboxClient,
  formatRuntimeFailure,
  isNativeOnlyRefusal,
  loadPublishedSandbox,
} from './dist/hew-playground-sandbox.js';

const engineVersion = manifest.dependencies['@hew-lang/wasm'];

function bytecode(overrides = {}) {
  return {
    schema_version: 'hew.sandbox.bytecode.v1',
    package_id: 'pkg-1',
    hew_version: '0.6.2',
    compiler_version: '0.6.2',
    profile: 'sandbox-vm-export',
    ...overrides,
  };
}

function trace(overrides = {}) {
  return {
    schema_version: 'hew.sandbox.trace.v0',
    trace_id: 'trace-1',
    result: 'ok',
    final_state: {
      status: 'ok',
      exit_code: 0,
      stdout: ['hello\n'],
      stderr: [],
      diagnostics: [],
      sandbox_rejections: [],
    },
    ...overrides,
  };
}

function errorDiagnostic(message = 'boom') {
  return {
    severity: 'error',
    phase: 'parse',
    message,
    span: { start: 0, end: 1 },
    start_offset: 0,
    end_offset: 1,
    kind: 'parse_error',
    notes: [],
    suggestions: [],
  };
}

test('run() maps a successful trace to the result envelope', async () => {
  let interpreted = false;
  const client = new HewSandboxClient({
    compiler: {
      compileToSandboxBytecode: () => ({ diagnostics: [], bytecode: bytecode() }),
    },
    interpreter: {
      runBytecode: async () => {
        interpreted = true;
        return trace();
      },
      buildPlaygroundState: () => ({ schema_version: 'hew.sandbox.playground.v0' }),
    },
  });

  const result = await client.run('fn main() { println("hello"); }');
  assert.equal(interpreted, true);
  assert.equal(result.success, true);
  assert.equal(result.stdout, 'hello\n');
  assert.equal(result.stderr, '');
  assert.equal(result.exit_code, 0);
  assert.equal(result.status, 'ok');
  assert.equal(result.compiler_version, '0.6.2');
  assert.ok(result.trace);
  assert.deepEqual(result.state, { schema_version: 'hew.sandbox.playground.v0' });
});

test('run() short-circuits on compile diagnostics and never interprets', async () => {
  let interpreted = false;
  const client = createHewSandboxClient({
    compiler: {
      compileToSandboxBytecode: () => ({ diagnostics: [errorDiagnostic()], bytecode: null }),
    },
    interpreter: {
      runBytecode: async () => {
        interpreted = true;
        return trace();
      },
    },
  });

  const result = await client.run('fn main() {');
  assert.equal(interpreted, false);
  assert.equal(result.success, false);
  assert.equal(result.status, 'compile_error');
  assert.equal(result.trace, null);
  assert.equal(result.diagnostics.length, 1);
  assert.equal(result.engine, 'local');
  assert.equal(isNativeOnlyRefusal(result), false);
});

test('admission results preserve the VM decision and offer remote only for native capabilities', async () => {
  for (const [categories, remote] of [
    [['native_only'], true],
    [['not_implemented'], false],
    [['invalid_package'], false],
    [['native_only', 'not_implemented'], false],
    [[], false],
  ]) {
    const sandbox_rejections = categories.map((category) => ({
      category, code: 'unsupported', capability: 'FileRead::Open',
      message: 'Capability unavailable', span: null,
    }));
    const rejected = trace({ result: 'sandbox_rejected' });
    rejected.final_state.status = 'sandbox_rejected';
    rejected.final_state.stdout = [];
    rejected.final_state.exit_code = null;
    rejected.final_state.sandbox_rejections = sandbox_rejections;
    const client = createHewSandboxClient({
      compiler: { compileToSandboxBytecode: () => ({ diagnostics: [], bytecode: bytecode() }) },
      interpreter: { runBytecode: async () => rejected },
    });
    const result = await client.run('fn main() {}');
    assert.equal(result.status, 'sandbox_rejected');
    assert.equal(result.stdout, '');
    assert.deepEqual(result.sandbox_rejections, sandbox_rejections);
    assert.equal(isNativeOnlyRefusal(result), remote);
  }
});

test('run() forwards seed and stepBudget to the interpreter', async () => {
  let received;
  const client = new HewSandboxClient({
    compiler: { compileToSandboxBytecode: () => ({ diagnostics: [], bytecode: bytecode() }) },
    interpreter: {
      runBytecode: async (_pkg, options) => {
        received = options;
        return trace();
      },
    },
  });

  await client.run('fn main() {}', { seed: 7, stepBudget: 1000 });
  assert.deepEqual(received, { stepBudget: 1000, replay: { seed: 7 } });
});

test('loadPublishedSandbox compiles and runs through the published upstreams', async () => {
  const loaded = await loadPublishedSandbox();
  assert.equal(typeof loaded.compiler.compileToSandboxBytecode, 'function');
  assert.equal(typeof loaded.interpreter.runBytecode, 'function');
  assert.equal(loaded.compilerVersion, engineVersion);

  const client = new HewSandboxClient(loaded);
  const result = await client.run('fn main() { println("hi"); }');

  assert.equal(result.success, true, JSON.stringify(result.diagnostics));
  assert.equal(result.stdout, 'hi\n');
  assert.equal(result.exit_code, 0);
  assert.equal(result.compiler_version, `hew-wasm-${engineVersion}`);
  assert.equal(result.hew_version, engineVersion);
  assert.deepEqual(result.sandbox_rejections, []);
  assert.equal(result.state?.schema_version, 'hew.sandbox.playground.v0');
});

test('published engines normalize an offset timestamp captured from text', async () => {
  const client = new HewSandboxClient(await loadPublishedSandbox());
  const result = await client.run(`
import std.time.datetime;

fn main() {
    match "at 1970-01-01T01:29:59.999999999+01:30" {
        re"^at (?P<date_text>.+)$" => {
            let stamp = datetime.parse_iso8601(date_text).expect("timestamp");
            println(datetime.to_iso8601(stamp).expect("UTC representation"));
        }
        _ => panic("missing timestamp"),
    }
}
`);
  assert.equal(result.status, 'ok', JSON.stringify(result.sandbox_rejections));
  assert.equal(result.stdout, '1969-12-31T23:59:59.999999999Z\n');
});

test('published engines retain actor failure details and format a recovery message', async () => {
  const client = new HewSandboxClient(await loadPublishedSandbox());
  const result = await client.run(`
actor Worker {
    receive fn boom() -> i64 { panic("work failed"); }
    receive fn value() -> i64 { 42 }
}
supervisor Team {
    strategy: one_for_one;
    child worker: Worker;
}
fn main() -> i64 {
    let team = spawn Team;
    match team.worker.boom() {
        .Err(.Trapped(info)) => println(f"failure: {info.message}"),
        _ => println("unexpected result"),
    }
    let worker = team.worker;
    restarted(worker);
    worker.value().expect("worker restarted")
}
`);
  assert.equal(result.status, 'ok', JSON.stringify(result));
  assert.equal(result.exit_code, 42);
  assert.equal(result.stdout, 'failure: work failed\n');
  assert.deepEqual(result.sandbox_rejections, []);
});

test('published compiler preserves parse and type errors as local compile failures', async () => {
  const client = new HewSandboxClient(await loadPublishedSandbox());
  for (const source of [
    'fn main( {',
    'fn main() { let count: i64 = "not a number"; println(count); }',
  ]) {
    const result = await client.run(source);
    assert.equal(result.success, false);
    assert.equal(result.status, 'compile_error');
    assert.ok(result.diagnostics.some((diagnostic) => diagnostic.severity === 'error'));
    assert.equal(result.compiler_version, engineVersion);
    assert.equal(result.engine, 'local');
    assert.equal(result.trace, null);
    assert.equal(result.state, null);
    assert.deepEqual(result.sandbox_rejections, []);
    assert.equal(isNativeOnlyRefusal(result), false);
  }
});

test('published compiler retains related definition notes and actionable suggestions', async () => {
  const client = new HewSandboxClient(await loadPublishedSandbox());
  const duplicate = await client.run('fn same() {} fn same() {} fn main() {}');
  assert.equal(duplicate.status, 'compile_error');
  const definition = duplicate.diagnostics.find((diagnostic) => diagnostic.kind === 'E_DUPLICATE_DEFINITION');
  assert.equal(definition.channel, 'user');
  assert.equal(definition.notes[0].message, 'previous definition here');
  assert.deepEqual(definition.notes[0].span, { start: 0, end: 13 });
  const immutable = await client.run('fn main() { let text = "hello"; text = "again"; }');
  assert.ok(immutable.diagnostics.some((diagnostic) => diagnostic.suggestions.includes('consider changing this to `var text`')));
});

test('published VM reports TCP networking as an explicit native-only refusal', async () => {
  const client = new HewSandboxClient(await loadPublishedSandbox());
  const result = await client.run(`
import std.net;
fn main() {
    match net.connect("127.0.0.1:9") {
        .Ok(conn) => conn.close(),
        .Err(_) => println("unavailable"),
    }
}
`);

  assert.equal(result.success, false, JSON.stringify(result));
  assert.equal(result.status, 'sandbox_rejected', JSON.stringify(result.diagnostics));
  assert.equal(result.stdout, '');
  assert.equal(result.exit_code, null);
  assert.equal(result.compiler_version, `hew-wasm-${engineVersion}`);
  assert.equal(isNativeOnlyRefusal(result), true);
  assert.ok(result.sandbox_rejections.every((rejection) => rejection.capability === 'NativeIo::TcpConnect'));
  assert.deepEqual(result.sandbox_rejections, result.trace.final_state.sandbox_rejections);
});

test('nonzero exits and expired shutdown deadlines report unsuccessful runs', async () => {
  const client = new HewSandboxClient(await loadPublishedSandbox());
  const explicitExit = await client.run('fn main() { exit(17); }');
  assert.equal(explicitExit.status, 'ok');
  assert.equal(explicitExit.success, false);
  assert.equal(explicitExit.exit_code, 17);
  assert.equal(explicitExit.stderr, '');

  const deadline = await client.run(`
actor Sleeper {
    receive fn nap() { sleep(10s); }
}
fn main() {
    let sleeper = spawn Sleeper;
    let _ = mailbox(sleeper).nap();
    sleep(1s);
    println("closing");
    shutdown(within: 2s);
}`);
  assert.equal(deadline.success, false);
  assert.equal(deadline.exit_code, 1);
  assert.equal(deadline.stdout, 'closing\n');
  assert.match(deadline.stderr, /shutdown deadline/);
  assert.equal(deadline.diagnostics.length, 0);
});

test('runtime failure output reports panic details once and retains distinct trap details', async () => {
  const client = new HewSandboxClient(await loadPublishedSandbox());
  const panic = await client.run('fn main() { panic("custom panic detail"); }');
  assert.equal(formatRuntimeFailure(panic), panic.stderr.trimEnd());
  assert.match(panic.stderr, /custom panic detail/);

  const trap = await client.run('fn main() { let zero = 0; println(1 / zero); }');
  assert.match(formatRuntimeFailure(trap), /DivideByZero/);
  assert.match(formatRuntimeFailure(trap), /divide by zero/);
});

test('published VM preserves panic, trap, and step-budget results without remote fallback', async () => {
  const client = new HewSandboxClient(await loadPublishedSandbox());
  for (const [source, status, trapKind] of [
    ['fn main() { panic("sandbox panic"); }', 'panic', 'panic'],
    ['fn main() { let denominator = 0; println(1 / denominator); }', 'trap', 'divide_by_zero'],
    ['fn main() { var i = 0; while true { i = i + 1; } }', 'budget_exhausted', 'budget_exhausted'],
  ]) {
    const result = await client.run(source, { fixtureId: `sdk-${status}`, seed: 7, stepBudget: 25 });
    assert.equal(result.success, false);
    assert.equal(result.status, status, JSON.stringify(result));
    assert.equal(result.trace.final_state.status, status);
    assert.equal(result.trace.final_state.runtime_failures[0].trap_kind, trapKind);
    assert.equal(result.trace.fixture_id, `sdk-${status}`);
    assert.equal(result.trace.replay.seed, 7);
    assert.equal(result.trace.replay.step_budget, 25);
    assert.equal(result.engine, 'local');
    assert.deepEqual(result.sandbox_rejections, []);
    assert.equal(isNativeOnlyRefusal(result), false);
  }
});

test('published sandbox supports repeated loading and stateful actor execution', async () => {
  const loaded = await loadPublishedSandbox();
  const loadedAgain = await loadPublishedSandbox();
  assert.equal(loadedAgain.compilerVersion, loaded.compilerVersion);
  const client = new HewSandboxClient(loadedAgain);
  const source = `
actor Counter {
    var count: i64;
    receive fn increment(n: i64) -> i64 {
        count = count + n;
        count
    }
}
fn main() {
    let counter = spawn Counter { count: 0 };
    println(match counter.increment(5) { .Ok(value) => value, .Err(_) => 0 - 1 });
    println(match counter.increment(3) { .Ok(value) => value, .Err(_) => 0 - 1 });
}
`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await client.run(source, { seed: 11, stepBudget: 1000 });
    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.equal(result.stdout, '5\n8\n');
    assert.equal(result.exit_code, 0);
  }
});


test('live runs use host entropy without recording a replay or changing the next run', async () => {
  const client = new HewSandboxClient(await loadPublishedSandbox());
  const source = 'import std.uuid; fn main() { println(uuid.v4()); }';
  const live = await client.run(source, { live: true });
  assert.equal(live.success, true, JSON.stringify(live.diagnostics));
  assert.match(live.stdout, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\n$/);
  assert.equal(live.trace.replay.replayable, false);
  assert.deepEqual(live.trace.replay.inputs, []);
  assert.deepEqual(live.trace.events, []);
  assert.equal(live.state, null);
  for (const options of [{}, { live: false }, { live: true, seed: 1 }]) {
    const refused = await client.run(source, options);
    assert.equal(refused.status, 'sandbox_rejected');
    assert.equal(refused.stdout, '');
  }
  const replay = await client.run('fn main() { println(7); }', { seed: 7 });
  assert.equal(replay.stdout, '7\n');
  assert.equal(replay.trace.replay.seed, 7);
  assert.ok(replay.state);
});

test('a custom interpreter must explicitly support live runs', async () => {
  const client = new HewSandboxClient({
    compiler: { compileToSandboxBytecode: () => ({ diagnostics: [], bytecode: bytecode() }) },
    interpreter: { runBytecode: () => assert.fail('unexpected replay') },
  });
  await assert.rejects(client.run('fn main() {}', { live: true }), { code: 'live_unavailable' });
});

test('run waits for host completion before reading the trace or building state', async () => {
  let complete;
  const pending = new Promise((resolve) => { complete = resolve; });
  let stateBuilt = false;
  const client = createHewSandboxClient({
    compiler: { compileToSandboxBytecode: () => ({ diagnostics: [], bytecode: bytecode() }) },
    interpreter: {
      runBytecode: async (_pkg, options) => {
        assert.equal(options.stepBudget, 50);
        return pending;
      },
      buildPlaygroundState: (result) => {
        assert.equal(result.final_state.stdout[0], 'host completed\n');
        stateBuilt = true;
        return { schema_version: 'hew.sandbox.playground.v0' };
      },
    },
  });
  const result = client.run('fn main() {}', { stepBudget: 50 });
  let settled = false;
  result.then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(stateBuilt, false);
  const completed = trace();
  completed.final_state.stdout = ['host completed\n'];
  complete(completed);
  assert.equal((await result).stdout, 'host completed\n');
  assert.equal(stateBuilt, true);
});


test('published engines evaluate untyped arithmetic in its float context', async () => {
  const client = new HewSandboxClient(await loadPublishedSandbox());
  const result = await client.run(`
fn main() {
    let half: f64 = 7 / 2;
    assert(half == 3.5);
    println("ok");
}
`);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.stdout, 'ok\n');
});

test('published engines execute Unicode, hashing and URL operations in the sandbox', async () => {
  const client = new HewSandboxClient(await loadPublishedSandbox());
  const result = await client.run(`
import std.crypto.hash;
import std.net.url;

fn main() {
    assert('ǆ'.to_title() == 'ǅ');
    let digest = hash.sha256("Hew".to_bytes());
    println(digest.len());
    let endpoint = url.parse("https://example.com/api").expect("valid URL");
    println(endpoint.host());
    endpoint.close();
}
`);
  assert.equal(result.status, 'ok', JSON.stringify(result));
  assert.equal(result.stdout, '32\nexample.com\n');
  assert.equal(result.exit_code, 0);
});

test('published sandbox uses the compiler codec bridge for generic wire values', async () => {
  const client = new HewSandboxClient(await loadPublishedSandbox());
  const result = await client.run(`
import std.encoding.json;
import std.encoding.cbor;
#[wire]
type Parcel<T> { item: T; }
fn main() {
    let value: Parcel<string> = Parcel { item: "retained".to_upper() };
    assert(json.decode<Parcel<string>>(json.encode(value)).expect("JSON") == value);
    assert(cbor.decode<Parcel<string>>(cbor.encode(value)).expect("CBOR") == value);
    println(value.item);
}
`);
  assert.equal(result.status, 'ok', JSON.stringify(result));
  assert.equal(result.stdout, 'RETAINED\n');
  assert.equal(result.exit_code, 0);
});

for (const [format, document] of [['json', '{"count":7}'], ['toml', 'count = 7'], ['yaml', 'count: 7']]) {
  test(`published sandbox preserves independent ${format.toUpperCase()} values and parser errors`, async () => {
    const client = new HewSandboxClient(await loadPublishedSandbox());
    const result = await client.run(`
import std.encoding.${format};
fn main() {
    let original = ${format}.parse(${JSON.stringify(document)}).expect("document");
    var changed = original;
    changed.set("count", ${format}.from_int(9)).expect("mapping");
    let restored = ${format}.parse(changed.stringify().expect("encode")).expect("decode");
    assert(original.get_field("count").expect("mapping").expect("count").get_int().expect("integer") == 7);
    println(restored.get_field("count").expect("mapping").expect("count").get_int().expect("integer"));
    assert(${format}.parse("[").is_err());
}
`);
    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.equal(result.stdout, '9\n');
    assert.equal(result.exit_code, 0);
  });
}


test('published engines compose inferred captures, defaults, exact units and fallible steps', async () => {
  const loaded = await loadPublishedSandbox();
  const client = new HewSandboxClient(loaded);
  const source = `
fn scale(value: i64, factor: i64 = 2) -> i64 { value * factor }
machine Gate {
    events { Open; }
    emits { Ready; }
    state Closed;
    state Opened;
    on Open: Closed => Opened { emit Ready; Opened }
    default { state }
}
fn main() {
    let prefix = "ready".to_upper();
    let label = |value| f"{prefix}:{value}";
    var gate: Gate = .Closed;
    let outcome = gate.step(.Open).expect("step");
    assert(outcome.outputs.len() == 1);
    assert(gate.state_name() == "Opened");
    println(label(scale(21)));
    println(1.5ms.micros());
}
`;
  const result = await client.run(source);
  assert.equal(result.status, 'ok', JSON.stringify(result));
  assert.equal(result.stdout, 'READY:42\n1500\n');
  const compiler = await import('@hew-lang/wasm');
  const tests = JSON.parse(compiler.compileTestsToSandboxBytecode(source + '\n#[test] fn composed() { main(); }', 'cohort.hew'));
  assert.ok(!tests.error, JSON.stringify(tests));
  assert.equal(tests.tests.length, 1, JSON.stringify(tests));
  const trace = await loaded.interpreter.runBytecode(tests.tests[0].bytecode);
  assert.equal(trace.final_state.status, 'ok', JSON.stringify(trace));
  assert.equal(trace.final_state.stdout.join(''), 'READY:42\n1500\n');
});


test('published engines resolve embedded directory peers for single-source and project entries', async () => {
  const loaded = await loadPublishedSandbox();
  const source = String.raw`
import std.net.http.codec;
fn main() {
    let response = codec.parse_response("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
        .expect("valid response").expect("complete response");
    println(response.body());
}
`;
  const result = await new HewSandboxClient(loaded).run(source);
  assert.equal(result.status, 'ok', JSON.stringify(result));
  assert.equal(result.stdout, 'ok\n');

  const compiler = await import('@hew-lang/wasm');
  const project = JSON.parse(compiler.compileProjectToSandboxBytecode(JSON.stringify({
    entry: 'main.hew', files: [{ path: 'main.hew', source }],
  }), 'sandbox-vm-export'));
  assert.ok(project.bytecode, JSON.stringify(project));
  const trace = await loaded.interpreter.runBytecode(project.bytecode);
  assert.equal(trace.final_state.status, 'ok', JSON.stringify(trace));
  assert.equal(trace.final_state.stdout.join(''), 'ok\n');
});
