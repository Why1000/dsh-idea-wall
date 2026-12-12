// Tiny Node driver: create + read an idea through the plugin's own modules.
import { IdeaStore } from '../lib/store.js'
import { renderNoteMarkdown } from '../lib/prompts.js'

const dir = process.argv[2]
const store = new IdeaStore(dir)
await store.load()
const folder = await store.createFolder('自检')
const idea = await store.createIdea({ folderId: folder.id, title: '', noteText: '如果灵感能被读一遍就自动展开，人是不是会更愿意记录？' })
console.log('created', idea.id, '|', idea.title, '| gate=', JSON.stringify(store.gate(idea.id)))
await store.commitRead(idea, { tree: { summary: '读一遍就该长出结构', branches: [{ title: '触发时机', summary: '停笔即读', details: ['1.5 秒静默', '相同文字不重复读'] }] }, passId: 'pass-test' })
const gated = store.gate(idea.id)
console.log('after read gate=', JSON.stringify(gated))
await store.vote(idea.id, 'discard')
const sealed = store.snapshot().ideas.find(i => i.id === idea.id)
console.log('after discard', JSON.stringify({ scope: sealed.scope, locked: sealed.locked, noteText: sealed.noteText }))
await store.reveal(idea.id, true)
await store.vote(idea.id, 'keep')
console.log('markdown:\n' + renderNoteMarkdown(store.get(idea.id), null))
