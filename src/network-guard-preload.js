'use strict';
// Preloaded (--require) into worker threads and fork() children of an offline engine.
// It forces offline mode regardless of the child's environment.
require('./network-guard').install({ force: true });
