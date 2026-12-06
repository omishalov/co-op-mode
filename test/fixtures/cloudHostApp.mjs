// The app as a room's machine in the cloud runs it, in the cloud service's end-to-end test: the source, with the
// little the built file would carry that the host needs. The relay in that test hands out a launcher for this file
// as its build of the app, so the machine downloads and starts it as it would the real one.
globalThis.__UI_ASSETS__ = { 'index.html': '<!doctype html>' };
// The host starts the room's tool server as "node <the app's file> tools", as the built app does. Here the app's file
// is the launcher the machine downloaded, which says where it is.
if (process.env.CO_OP_MODE_TEST_APP_FILE) process.argv[1] = process.env.CO_OP_MODE_TEST_APP_FILE;
await import('../../src/cli.ts');
