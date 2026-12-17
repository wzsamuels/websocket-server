module.exports = {
  apps: [{
    name: 'websocket-server',
    script: 'server.js',
    max_memory_restart: '1G',
    watch: false,
    env: {
      NODE_ENV: 'production',
    },
    log_date_format: 'YYYY-MM-DD HH:mm:ss',
    merge_logs: true
  }]
};
