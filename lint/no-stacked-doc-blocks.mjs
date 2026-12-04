const isDocBlock = comment => comment.type === 'Block' && comment.value.startsWith('*')

export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      stacked: 'Two doc blocks with nothing between them describe one node. Merge them into one block, or delete the one that is stale.',
    },
  },
  create(context) {
    const { sourceCode } = context
    return {
      'Program:exit'() {
        const docs = sourceCode.getAllComments().filter(isDocBlock)
        for (let index = 1; index < docs.length; index++) {
          const [previous, current] = [docs[index - 1], docs[index]]
          if (sourceCode.text.slice(previous.range[1], current.range[0]).trim() === '') {
            context.report({ loc: current.loc, messageId: 'stacked' })
          }
        }
      },
    }
  },
}
