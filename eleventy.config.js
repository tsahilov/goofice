module.exports = function (conf) {
  conf.addWatchTarget('./src/styles');
  // Подключённые CSS-файлы должны читаться заново при каждой сборке.
  conf.amendLibrary('njk', (environment) => {
    conf.on('eleventy.before', () => environment.invalidateCache());
  });
  conf.addPassthroughCopy('./src/fonts');
  conf.addPassthroughCopy('./src/assets');
  conf.addPassthroughCopy('./src/scripts');
  conf.addPassthroughCopy({ './legacy/archive': 'archive' });
  conf.addPassthroughCopy({ './legacy/resources/styles.css': 'styles.css' });
  conf.addPassthroughCopy({ './legacy/resources/fonts': 'assets/fonts' });

  return {
    pathPrefix: process.env.SITE_PATH_PREFIX || '/',
    dir: { input: './src', includes: 'includes' },
    htmlTemplateEngine: 'njk'
  };
};
