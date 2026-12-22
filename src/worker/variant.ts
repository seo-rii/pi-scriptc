// What this build contains. scripts/build-worker.mjs --variant sets both values at compile time, so the compilers
// leave out the code behind a false one. Without the build script, both parts are present.
export const HAS_TERMINAL = process.env.PI_SCRIPTC_TERMINAL !== "0";
/** Everything that starts Node: Pi's own CLI, the dynamic extension host and the image helper. */
export const HAS_NODE_HOSTS = process.env.PI_SCRIPTC_NODE_HOSTS !== "0";
