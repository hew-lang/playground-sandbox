/**
 * @hew-lang/playground-sandbox
 *
 * Local / in-browser execution client for Hew. It is the complement to
 * `@hew-lang/playground-client`, which runs code remotely over HTTP: this
 * package executes Hew on the client. Runs are deterministic by default.
 *
 * It is the *glue* between two upstream artifacts from the `hew-lang/hew`
 * monorepo:
 *   - `@hew-lang/wasm` — the wasm compiler. `compileToSandboxBytecode`
 *     checks and lowers source through the native compiler semantics to verified
 *     SIR, then emits a package for the sandbox VM.
 *   - `@hew-lang/sandbox-vm` — the TypeScript interpreter.
 *     `runBytecode` executes a package into a `SandboxTrace`, and
 *     `buildPlaygroundState` shapes that trace for a playground UI.
 *
 * Inject the `compiler` and `interpreter` implementations yourself via
 * {@link HewSandboxClientOptions}, or use {@link loadPublishedSandbox} to load
 * the published upstream packages.
 */

/** Human-facing profile alias understood by the sandbox compiler. */
export const DEFAULT_SANDBOX_PROFILE = 'sandbox-vm-export';

// ---------------------------------------------------------------------------
// Structural mirrors of upstream types (only the subset the glue touches).
// Full definitions live in @hew-lang/wasm and @hew-lang/sandbox-vm.
// ---------------------------------------------------------------------------

export interface SandboxDiagnosticSpan {
  start: number;
  end: number;
}

/** A related source location supplied by the compiler. */
export interface SandboxDiagnosticNote {
  span: SandboxDiagnosticSpan;
  start_offset: number;
  end_offset: number;
  message: string;
  source_module?: string;
}

/** Mirror of `hew-wasm`'s `Diagnostic`. */
export interface SandboxDiagnostic {
  severity: string;
  channel: string;
  phase: string;
  message: string;
  span: SandboxDiagnosticSpan;
  start_offset: number;
  end_offset: number;
  kind: string;
  notes: SandboxDiagnosticNote[];
  suggestions: string[];
  source_module?: string;
}

/**
 * Mirror of `@hew-lang/sandbox-vm`'s `SandboxBytecodePackage` (identity fields
 * only — the package is produced by the compiler and handed straight to the
 * interpreter, so this client only reads its version/identity metadata).
 */
export interface SandboxBytecodePackage {
  schema_version: string;
  package_id: string;
  hew_version: string;
  compiler_version: string;
  profile: string;
}

/** Mirror of `hew-wasm`'s `CompileOutput`. */
export interface CompileOutput {
  diagnostics: SandboxDiagnostic[];
  bytecode: SandboxBytecodePackage | null;
}

export type SandboxRuntimeStatus =
  | 'ok'
  | 'compile_error'
  | 'sandbox_rejected'
  | 'runtime_failure'
  | 'budget_exhausted'
  | 'panic'
  | 'trap';

/** Admission decisions produced by the VM before program execution. */
export interface SandboxRejection {
  category: 'native_only' | 'not_implemented' | 'invalid_package';
  code: string;
  capability: string | null;
  message: string;
  span: unknown;
}

export interface SandboxTraceFinalState {
  status: SandboxRuntimeStatus;
  exit_code: number | null;
  stdout: string[];
  stderr: string[];
  runtime_failures?: { message: string }[];
  diagnostics: unknown[];
  sandbox_rejections: SandboxRejection[];
}

/** Structural subset of `@hew-lang/sandbox-vm`'s `SandboxTrace`. */
export interface SandboxTrace {
  schema_version: 'hew.sandbox.trace.v0';
  trace_id: string;
  /** Live execution omits the history needed for replay. */
  replay?: { replayable?: false };
  result: SandboxRuntimeStatus;
  final_state: SandboxTraceFinalState;
}

/** Structural subset of `@hew-lang/sandbox-vm`'s `PlaygroundState`. */
export interface PlaygroundState {
  schema_version: 'hew.sandbox.playground.v0';
}

export interface SandboxRunOptions {
  /** Sandbox profile alias; defaults to the client profile. */
  profile?: string;
  /** Fixture identifier recorded in the resulting trace. */
  fixtureId?: string;
  /** Deterministic step budget forwarded to the interpreter. */
  stepBudget?: number;
  /** Deterministic PRNG seed forwarded to the interpreter replay config. */
  seed?: number;
  /** Read host time and entropy without recording a replay. Incompatible with a seed. */
  live?: boolean;
}

// ---------------------------------------------------------------------------
// Ports (dependency injection). These mirror the upstream public surfaces.
// ---------------------------------------------------------------------------

/** Port for `@hew-lang/wasm`'s `compileToSandboxBytecode`. */
export interface SandboxCompiler {
  compileToSandboxBytecode(
    source: string,
    profile?: string,
  ): CompileOutput | Promise<CompileOutput>;
}

/** Port for `@hew-lang/sandbox-vm`'s interpreter surface. */
export interface SandboxInterpreter {
  runBytecode(pkg: SandboxBytecodePackage, options?: Record<string, unknown>): SandboxTrace | Promise<SandboxTrace>;
  runForResult?(pkg: SandboxBytecodePackage, options: Record<string, unknown>): SandboxTrace | Promise<SandboxTrace>;
  buildPlaygroundState?(trace: SandboxTrace): PlaygroundState;
}

/**
 * Normalized result envelope. The `success`/`stdout`/`stderr`/`exit_code`
 * fields intentionally mirror `@hew-lang/playground-client`'s `RunResponse`
 * so a UI can treat remote and local execution uniformly; `status`, `trace`,
 * and `state` are sandbox-only extensions.
 */
export interface SandboxRunResult {
  success: boolean;
  stdout: string;
  stderr: string;
  exit_code: number | null;
  status: SandboxRuntimeStatus;
  diagnostics: SandboxDiagnostic[];
  compiler_version?: string;
  hew_version?: string;
  sandbox_rejections: SandboxRejection[];
  trace: SandboxTrace | null;
  state: PlaygroundState | null;
  /** Which engine produced this result. This package only ever produces `'local'`. */
  engine: 'local';
}

export interface HewSandboxClientOptions {
  /** Injected `@hew-lang/wasm` compiler. */
  compiler: SandboxCompiler;
  /** Injected `@hew-lang/sandbox-vm` interpreter. */
  interpreter: SandboxInterpreter;
  /** Default sandbox profile for every `run()`. Defaults to `'sandbox-vm-export'`. */
  profile?: string;
  /**
   * The `@hew-lang/wasm` package version, reported on every result
   * (including compile failures, which carry no bytecode package to read a
   * version from). {@link loadPublishedSandbox} fills this in automatically.
   */
  compilerVersion?: string;
}

export class PlaygroundSandboxError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PlaygroundSandboxError';
    this.code = code;
  }
}

/** Present the program's stderr and any additional failure details the VM recorded. */
export function formatRuntimeFailure(
  result: Pick<SandboxRunResult, 'status' | 'stderr' | 'exit_code' | 'trace'>,
): string {
  const messages = [result.stderr.trimEnd()].filter(Boolean);
  const stderrLines = result.stderr.trimEnd().split('\n');
  for (const failure of result.trace?.final_state.runtime_failures ?? []) {
    const message = failure.message.trim();
    if (message && !stderrLines.some((line) => line === message || line.endsWith(`: ${message}`))) {
      messages.push(message);
    }
  }
  if (messages.length) return [...new Set(messages)].join('\n');

  if (result.status === 'budget_exhausted') {
    return 'Execution reached the local sandbox step limit. Check for an infinite loop or reduce the amount of work.';
  }
  if (result.status === 'trap') return 'The program trapped during execution.';
  if (result.status === 'panic') return 'The program panicked during execution.';
  if (result.exit_code !== null && result.exit_code !== 0) return `Program exited with status ${result.exit_code}.`;
  return 'The program could not complete.';
}

export class HewSandboxClient {
  private readonly compiler: SandboxCompiler;
  private readonly interpreter: SandboxInterpreter;
  private readonly profile: string;
  private readonly compilerVersion?: string;

  constructor(options: HewSandboxClientOptions) {
    this.compiler = options.compiler;
    this.interpreter = options.interpreter;
    this.profile = options.profile ?? DEFAULT_SANDBOX_PROFILE;
    this.compilerVersion = options.compilerVersion;
  }

  async run(source: string, options: SandboxRunOptions = {}): Promise<SandboxRunResult> {
    const profile = options.profile ?? this.profile;
    const compiled = await this.compiler.compileToSandboxBytecode(source, profile);
    const diagnostics = compiled.diagnostics ?? [];

    if (!compiled.bytecode || hasErrorDiagnostic(diagnostics)) {
      return {
        success: false,
        stdout: '',
        stderr: '',
        exit_code: null,
        status: 'compile_error',
        diagnostics,
        compiler_version: this.compilerVersion,
        sandbox_rejections: [],
        trace: null,
        state: null,
        engine: 'local',
      };
    }

    const runOptions = toInterpreterOptions(options);
    let trace: SandboxTrace;
    if (options.live === true) {
      if (!this.interpreter.runForResult) {
        throw new PlaygroundSandboxError('live_unavailable', 'Live execution requires an interpreter with runForResult.');
      }
      trace = await this.interpreter.runForResult(compiled.bytecode, { ...runOptions, live: true });
    } else {
      trace = await this.interpreter.runBytecode(compiled.bytecode, runOptions);
    }
    const state = options.live === true ? null : this.interpreter.buildPlaygroundState?.(trace) ?? null;
    const final = trace.final_state;

    return {
      success: trace.result === 'ok' && final.exit_code === 0,
      stdout: (final?.stdout ?? []).join(''),
      stderr: (final?.stderr ?? []).join(''),
      exit_code: final?.exit_code ?? null,
      status: trace.result,
      diagnostics,
      compiler_version: compiled.bytecode.compiler_version ?? this.compilerVersion,
      hew_version: compiled.bytecode.hew_version,
      sandbox_rejections: final.sandbox_rejections,
      trace,
      state,
      engine: 'local',
    };
  }
}

export function createHewSandboxClient(options: HewSandboxClientOptions): HewSandboxClient {
  return new HewSandboxClient(options);
}

export function isPlaygroundSandboxError(error: unknown): error is PlaygroundSandboxError {
  return error instanceof PlaygroundSandboxError;
}

/** Offer remote execution only when every admission refusal is a native capability. */
export function isNativeOnlyRefusal(
  result: Pick<SandboxRunResult, 'status' | 'sandbox_rejections'>,
): boolean {
  return result.status === 'sandbox_rejected'
    && result.sandbox_rejections.length > 0
    && result.sandbox_rejections.every((rejection) => rejection.category === 'native_only');
}

export interface SandboxLoadOptions {
  /** Bundler-emitted URL of wasm_bg.wasm (for example, a Vite ?url import). */
  wasmUrl?: string;
}

export async function loadPublishedSandbox(options: SandboxLoadOptions = {}): Promise<{
  compiler: SandboxCompiler;
  interpreter: Pick<SandboxInterpreter, 'buildPlaygroundState'> & Pick<typeof import('@hew-lang/sandbox-vm'), 'runBytecode' | 'runForResult'>;
  /**
   * The installed `@hew-lang/wasm` package version, best-effort. Used
   * to report `compiler_version` on results that carry no bytecode package
   * (compile errors and native-only refusals).
   */
  compilerVersion?: string;
}> {
  const wasmModule = await import('@hew-lang/wasm');
  await initializeSandboxWasm(wasmModule, options.wasmUrl);

  const vmModule = await import('@hew-lang/sandbox-vm');
  const compileToSandboxBytecode = requireExport<
    (source: string, profile: string) => string | CompileOutput
  >(wasmModule, 'compileToSandboxBytecode', '@hew-lang/wasm');
  const runBytecode = requireExport<typeof vmModule.runBytecode>(
    vmModule,
    'runBytecode',
    '@hew-lang/sandbox-vm',
  );
  const bridges = vmModule.bridgesFromWasmModule(wasmModule);
  const buildPlaygroundState = optionalExport<SandboxInterpreter['buildPlaygroundState']>(
    vmModule,
    'buildPlaygroundState',
  );

  return {
    compiler: {
      compileToSandboxBytecode(source: string, profile = DEFAULT_SANDBOX_PROFILE): CompileOutput {
        return parseCompileOutput(compileToSandboxBytecode(source, profile));
      },
    },
    interpreter: {
      runBytecode: (pkg, runOptions) => runBytecode(pkg, { ...runOptions, ...bridges }),
      runForResult: (pkg, runOptions, budget) => vmModule.runForResult(pkg, { ...runOptions, ...bridges }, budget),
      ...(buildPlaygroundState ? { buildPlaygroundState } : {}),
    },
    compilerVersion: await readCompilerVersion(),
  };
}

/**
 * Best-effort read of `@hew-lang/wasm`'s own `package.json` version.
 * Node resolves this reliably via `createRequire`; bundler-based browser
 * builds may not (no `package.json` export map entry today), in which case
 * this resolves to `undefined` and callers fall back to omitting the field.
 */
async function readCompilerVersion(): Promise<string | undefined> {
  // Node resolves this reliably via createRequire. In a bundled browser
  // build there is no filesystem to read package.json from directly; a site
  // wanting compiler_version there should pass HewSandboxClientOptions.compilerVersion
  // explicitly (e.g. inlined at build time from its own dependency lockfile).
  if (!isNodeRuntime()) {
    return undefined;
  }
  try {
    const { createRequire } = await import('node:module');
    const { readFileSync } = await import('node:fs');
    const require = createRequire(import.meta.url);
    const pkgPath = require.resolve('@hew-lang/wasm/package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version;
  } catch {
    return undefined;
  }
}

type SandboxWasmModule = typeof import('@hew-lang/wasm');

async function initializeSandboxWasm(wasmModule: SandboxWasmModule, wasmUrl?: string): Promise<void> {
  if (isNodeRuntime()) {
    const wasmBytes = await readNodeCompilerBytes();
    if (typeof wasmModule.initSync === 'function') {
      wasmModule.initSync({ module: wasmBytes });
      return;
    }
    await wasmModule.default(wasmBytes);
    return;
  }

  await wasmModule.default(wasmUrl ? { module_or_path: wasmUrl } : undefined);
}

function parseCompileOutput(output: string | CompileOutput): CompileOutput {
  if (typeof output !== 'string') {
    return output;
  }
  return JSON.parse(output) as CompileOutput;
}

function requireExport<T>(
  module: Record<string, unknown>,
  name: string,
  packageName: string,
): T {
  const value = module[name];
  if (typeof value !== 'function') {
    throw new PlaygroundSandboxError(
      'upstream_export_missing',
      `${packageName} did not export required function ${name}.`,
    );
  }
  return value as T;
}

function optionalExport<T>(module: Record<string, unknown>, name: string): T | undefined {
  const value = module[name];
  return typeof value === 'function' ? (value as T) : undefined;
}

function isNodeRuntime(): boolean {
  return Boolean(
    (globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node,
  );
}

async function readNodeCompilerBytes(): Promise<Uint8Array> {
  const { createRequire } = (await import('node:module')) as {
    createRequire(url: string): { resolve(specifier: string): string };
  };
  const { readFileSync } = (await import('node:fs')) as {
    readFileSync(path: string): Uint8Array;
  };
  const require = createRequire(import.meta.url);
  return readFileSync(require.resolve('@hew-lang/wasm/wasm_bg.wasm'));
}

function hasErrorDiagnostic(diagnostics: SandboxDiagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.severity === 'error');
}

function toInterpreterOptions(options: SandboxRunOptions): Record<string, unknown> {
  const interpreterOptions: Record<string, unknown> = {};
  if (options.fixtureId !== undefined) {
    interpreterOptions.fixtureId = options.fixtureId;
  }
  if (options.stepBudget !== undefined) {
    interpreterOptions.stepBudget = options.stepBudget;
  }
  if (options.seed !== undefined) {
    interpreterOptions.replay = { seed: options.seed };
  }
  return interpreterOptions;
}
