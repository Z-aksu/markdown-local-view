const path = require('node:path');
const { markdownExtensions } = require('./markdown-extensions.mjs');

function isMarkdownFile(fileName) {
    return markdownExtensions.has(path.extname(fileName).toLowerCase());
}

module.exports = { isMarkdownFile };
