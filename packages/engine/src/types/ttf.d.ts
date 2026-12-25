/** `import path from '*.ttf' with { type: 'file' }`: the file's path, inside a compiled binary too. */
declare module '*.ttf' {
  const path: string;
  export default path;
}
