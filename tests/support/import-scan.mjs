import ts from 'typescript'

/** The specifier of every top-level `import ... from`, side-effect `import 'x'` and `export ... from`, in source order. */
export const staticImportsOf = source => ts.createSourceFile('script.mjs', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS).statements
  .filter(statement => (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier !== undefined)
  .map(statement => statement.moduleSpecifier.text)

/** Every `import(...)` call: its specifier (undefined when it is not a plain string), where it starts, and whether it sits inside `const run`. */
export const dynamicImportsOf = source => {
  const file = ts.createSourceFile('script.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const found = []
  const visit = (node, inRun) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments
      const plain = argument !== undefined && (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument))
      found.push({ specifier: plain ? argument.text : undefined, start: node.getStart(file), inRun })
    }
    ts.forEachChild(node, child => visit(child, inRun))
  }
  for (const statement of file.statements) {
    visit(statement, ts.isVariableStatement(statement) && statement.declarationList.declarations.some(declaration => declaration.name.getText(file) === 'run'))
  }
  return found
}
