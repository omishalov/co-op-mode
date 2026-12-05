@echo off
rem A stand-in for claude.cmd, the wrapper npm puts on Windows. Used only by tests; see fake-claude.mjs.
node "%~dp0fake-claude.mjs" %*
