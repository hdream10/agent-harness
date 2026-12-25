// The first match wins: a fixture of an e2e suite is a fixture.
export const KINDS = [
  ['fixtures', 'фикстуры', /(^|\/)(__fixtures__|fixtures?|__mocks__|mocks?|testdata|test-data|__snapshots__)\/|\.snap$/i],
  ['e2e', 'e2e', /(^|\/)[^/]*(e2e|cypress|playwright)[^/]*\/|\.(e2e|cy)\.[^/]+$/i],
  ['stories', 'stories', /\.stories\.[^/]+$|(^|\/)\.storybook\//i],
  ['tests', 'тесты', /(^|\/)(__)?(tests?|specs?)([-_][^/]*)?\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$/i],
  ['docs', 'документация', /(^|\/)docs?\/|\.(md|mdx|rst|adoc|txt)$/i],
  ['i18n', 'переводы', /(^|\/)(locales?|i18n|translations?)\//i],
  ['generated', 'сгенерированное', /(^|\/)(dist|build|generated|__generated__)\/|(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock)$|\.min\.(js|css)$|\.map$|\.generated\./i],
  ['styles', 'стили', /\.(s?css|sass|less|styl|pcss)$|(^|\/)styles?\/|(^|[./])(styles?|styled)\.[cm]?[jt]sx?$/i],
  ['code', 'код', /(?:)/],
];
export const kindOf = (file) => KINDS.find(([, , pattern]) => pattern.test(file))[0];
