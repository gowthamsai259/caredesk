const path = require('node:path');

const projectRoot = __dirname;

module.exports = {
  apps: [
        {
      name: 'care-desk-backend',
      script: path.join(
        projectRoot,
        'backend',
        'node_modules',
        '@nestjs',
        'cli',
        'bin',
        'nest.js',
      ),
      args: 'start --watch',
      cwd: path.join(projectRoot, 'backend'),
      node_args: '--env-file=../.env',
      autorestart: true,
      watch: false,
      time: true,
      env: {
        PORT: '8059',
      },
    },
    {
      name: 'care-desk-frontend',
      script: 'cmd.exe',
      args: '/d /s /c "npm run dev"',
      interpreter: 'none',
      cwd: path.join(projectRoot, 'frontend'),
      autorestart: true,
      watch: false,
      time: true,
    },

  ],
};
