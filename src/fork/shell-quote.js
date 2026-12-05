'use strict';
// Quote one argument for the shell that runs a provider hook command. JSON quoting is not shell quoting: `$(...)`,
// backticks and `$VAR` still expand inside double quotes. POSIX shells get single quotes; Windows keeps double quotes.
function shellQuote(value, platform = process.platform) {
  const text = String(value);
  if (platform === 'win32') return JSON.stringify(text);
  return `'${text.replace(/'/g, "'\\''")}'`;
}

module.exports = { shellQuote };
