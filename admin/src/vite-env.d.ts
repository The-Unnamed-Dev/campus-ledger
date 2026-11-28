/**
 * Vite 的资源导入类型声明。
 *
 * 没有它，`import './styles.css'` 这类副作用导入在 tsc 下报错；
 * vite 自己处理真实打包，tsc 只做类型检查。
 */
declare module '*.css' {
  const content: string;
  export default content;
}
