/** Whether this build has the parts that run under Node: Pi's own CLI, the dynamic extension host and the image helper. */
// scripts/build-worker.mjs --variant sets the value at compile time.
export const HAS_NODE_HOSTS = process.env.PI_SCRIPTC_NODE_HOSTS !== "0";
