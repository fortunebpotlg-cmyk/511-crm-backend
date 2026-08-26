module.exports = {
  apps: [
    {
      name: 'vicidial-proxy',
      script: 'vicidial-proxy.js',
      cwd: __dirname,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000,
      env: {
        PROXY_PORT: 3099,
        PROXY_SECRET: '511-vicidial-proxy-secret-2024',
        VICIDIAL_BASE_URL: 'https://511enterprise.flexodialer.com',
      },
    },
    {
      name: 'vicidial-tunnel',
      script: 'tunnel-manager.js',
      cwd: __dirname,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 10000,
    },
  ],
};
