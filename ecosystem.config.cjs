const path = require("node:path")

module.exports = {
  apps: [{
    name: "markdown-view",
    script: path.join(__dirname, "bin/doc-server.js"),
    cwd: "D:/macbit-store/学习笔记",
  }],
}
