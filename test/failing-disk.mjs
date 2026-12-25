// Preloaded into a server under test (NODE_OPTIONS=--import=…): the file the
// server creates goes wrong at the step FAIL_AT names.
//
//   close   every write succeeds and closing the file reports a full quota,
//           which is what NFS and SMB do: the bytes go into a cache first
//   chmod   the file cannot be given a mode, as on a filesystem without them
//
// Nothing outside the process can bring either about, the way the client's
// `fileLimit` does for the write itself. Only a file opened with numeric flags
// that include O_CREAT is touched, and that is the letter and nothing else.
import fs, { constants } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const { openSync, closeSync, fchmodSync } = fs;
const step = process.env.FAIL_AT;
const created = new Set();
const failure = (code, what) => Object.assign(new Error(`${code}: ${what}`), { code });

fs.openSync = (path, flags, mode) => {
  const fd = openSync(path, flags, mode);
  if (typeof flags === 'number' && flags & constants.O_CREAT) created.add(fd);
  return fd;
};
fs.fchmodSync = (fd, mode) => {
  if (step === 'chmod' && created.has(fd)) throw failure('EPERM', 'operation not permitted, fchmod');
  return fchmodSync(fd, mode);
};
fs.closeSync = fd => {
  closeSync(fd);
  if (created.delete(fd) && step === 'close') throw failure('EDQUOT', 'disk quota exceeded, close');
};
syncBuiltinESMExports();
