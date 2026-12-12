// scriptc 0.5.2: process.argv and import.meta in a native executable do not have Node's shape.
//   Node:   argv[0] = absolute node path, argv[1] = absolute path of the script, import.meta.url = the running file.
//   native: argv[0] = "scriptc", argv[1] = the executable path exactly as invoked (relative, or a bare name found
//           through PATH), import.meta.url = the .ts SOURCE file at build time (file:///.../argv-import-meta-shape.ts).
//   scriptc build test/scriptc-repros/argv-import-meta-shape.ts -o /tmp/repro && (cd /tmp && ./repro a)
// Found by probes/c10-modules.ts.
console.log(JSON.stringify({ argv: process.argv, execPath: process.execPath, url: import.meta.url, dirname: import.meta.dirname }));
