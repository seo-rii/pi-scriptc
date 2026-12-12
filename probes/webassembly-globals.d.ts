// Typecheck-only declarations for the part of the WebAssembly JS API that probes/c11b-wasm.ts uses. The base
// tsconfig has lib ES2024 without DOM, and @types/node does not declare WebAssembly. scriptc does not read this file.
declare namespace WebAssembly {
	interface ModuleExportDescriptor { name: string; kind: string }
	interface ModuleImportDescriptor { module: string; name: string; kind: string }
	class Module {
		static exports(module: Module): ModuleExportDescriptor[];
		static imports(module: Module): ModuleImportDescriptor[];
	}
	class Instance {
		readonly exports: Record<string, unknown>;
	}
	class Memory {
		constructor(descriptor: { initial: number; maximum?: number });
		readonly buffer: ArrayBuffer;
		grow(delta: number): number;
	}
	interface WebAssemblyInstantiatedSource { instance: Instance; module: Module }
	class CompileError extends Error {}
	class LinkError extends Error {}
	class RuntimeError extends Error {}
	function validate(bytes: BufferSource): boolean;
	function compile(bytes: BufferSource): Promise<Module>;
	function instantiate(bytes: BufferSource, imports?: Record<string, Record<string, unknown>>): Promise<WebAssemblyInstantiatedSource>;
}
type BufferSource = ArrayBufferView | ArrayBuffer;
