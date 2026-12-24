/* Serves the built page on every interface, apart from the harness's own servers.
   `pnpm pm2:start` builds first; the port is the only setting. */
module.exports = {
  apps: [
    {
      name: "daedalus-landing",
      script: "node_modules/vite/bin/vite.js",
      args: `preview --host 0.0.0.0 --port ${process.env.LANDING_PORT || "4004"} --strictPort`,
      cwd: __dirname,
      instances: 1,
      exec_mode: "fork",
      time: true,
    },
  ],
}
