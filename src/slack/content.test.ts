import { expect, test } from 'bun:test'
import { buildContent, resendable } from './content'

const base = {
	text: 'hi',
	author_name: 'a',
	ts: '1798000000.000100',
	from_url: 'https://x.slack.com/archives/C1/p1798000000000100',
}

test('public messages are linked', () => {
	expect(buildContent(base, true)).toMatchObject({ kind: 'link', url: base.from_url })
})

test('private messages are copied without channel pings', () => {
	const content = buildContent(
		{
			...base,
			message_blocks: [
				{
					message: {
						blocks: [
							{
								type: 'rich_text',
								block_id: 'x',
								elements: [
									{
										type: 'rich_text_section',
										elements: [{ type: 'broadcast', range: 'channel' }],
									},
								],
							},
						],
					},
				},
			],
		},
		false,
	)
	expect(content.kind).toBe('copy')
	const json = JSON.stringify(content)
	expect(json).toContain('@channel')
	expect(json).not.toContain('"broadcast"')
	expect(json).not.toContain('block_id')
})

test('private text falls back to a section, mentions defused', () => {
	const json = JSON.stringify(buildContent({ ...base, text: '<!here> yo' }, false))
	expect(json).toContain('@here yo')
})

test('private files are carried along in the container', () => {
	const file = { name: 'a.pdf', mimetype: 'application/pdf', url_private: 'https://x' }
	const content = buildContent({ ...base, channel_id: 'D1', files: [file] }, false)
	expect(content).toMatchObject({ kind: 'copy', files: [file] })
	expect(JSON.stringify(content)).toContain('a.pdf (in thread)')
	expect(JSON.stringify(content)).toContain('From a direct message')
})

test('files that cannot be downloaded keep the forward', () => {
	expect(buildContent({ ...base, files: [{}] }, false)).toEqual({ kind: 'forward' })
})

test('read-back containers drop what Slack added', () => {
	const read = {
		type: 'container',
		block_id: 'b',
		title: {},
		rich_text_title: { type: 'rich_text' },
	}
	expect(resendable(read)).toEqual({ type: 'container', rich_text_title: { type: 'rich_text' } })
})
