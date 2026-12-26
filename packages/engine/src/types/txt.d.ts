/** Allows TypeScript to understand `import list from '*.txt' with { type: 'text' }` */
declare module '*.txt' {
  const content: string;
  export default content;
}
