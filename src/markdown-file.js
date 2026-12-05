const path = require('node:path');
const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdown', '.mkdn', '.mkd', '.mdwn']);

function isMarkdownFile(fileName) {
    return MARKDOWN_EXTENSIONS.has(path.extname(fileName).toLowerCase());
}

module.exports = { isMarkdownFile };
