@echo off
rem A stand-in for codex.cmd, the wrapper npm puts on Windows. Used only by tests; see fake-codex.mjs.
node "%~dp0fake-codex.mjs" %*
