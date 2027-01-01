// A service worker has no files. The session writes none here: it is given no metrics folder.
const none = () => { throw Error('no_files'); };
export const appendFileSync = none, mkdirSync = none, renameSync = none, statSync = none, readFileSync = none;
