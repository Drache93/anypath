// fflate's module build is in a package not marked as modules. Bare up to 1.40.0
// (Android's among them) reads that as a script and ends the app; its CommonJS
// build is read by all of them.
module.exports = require('fflate/browser')
