'use strict';

// A resume handle ends up as a launch argument (`--resume <handle>`, `resume <handle>`). Handles come from
// agent hooks, terminal output and restored backups, so none is trusted. A leading dash would make the CLI
// read it as an option (`--dangerously-skip-permissions`), and a control character has no place in one.

// Any provider: one argv element that is not an option. Spaces are allowed (Pi uses a transcript path).
const SAFE_HANDLE = /^(?!-)[^\x00-\x1f\x7f]{1,4096}$/;
// Custom commands substitute the handle into a user's command line, so they get a plain token.
const SAFE_CUSTOM_HANDLE = /^(?!-)[\w.:@/-]{1,256}$/;

const isSafeResumeHandle = (value) => typeof value === 'string' && SAFE_HANDLE.test(value);
const isSafeCustomHandle = (value) => typeof value === 'string' && SAFE_CUSTOM_HANDLE.test(value);

module.exports = { isSafeCustomHandle, isSafeResumeHandle };
