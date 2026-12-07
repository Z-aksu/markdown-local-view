const path = require("node:path")

module.exports = {
  apps: [{
    name: "md-open",
    script: path.join(__dirname, "bin/md-open.js"),
    cwd: "D:/macbit-store/学习笔记",
  }],
}
