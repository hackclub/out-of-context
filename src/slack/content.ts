// Forwarding a forward puts the real message two levels deep, which Slack on
// mobile shows as an empty "From a private conversation" card. Everything here
// keeps the message at most one level deep.
import type { AnyBlock } from '@slack/types'
import type { Attachment } from '../../node_modules/slack.ts/src/api/types/message'

export type SourceAttachment = Attachment & {
	files?: unknown[]
	message_blocks?: { message?: { blocks?: AnyBlock[] } }[]
}

export type Content =
	// public channel: Slack unfurls the permalink itself, files and all
	| { kind: 'link'; url: string; blocks: AnyBlock[] }
	// private channel or DM: the bot can't see it, so rebuild it from the forward
	| { kind: 'copy'; blocks: AnyBlock[] }
	// private with nothing we can rebuild (e.g. files): keep forwarding
	| { kind: 'forward' }

// a copied message must not ping a channel or a whole user group
function quiet(node: any): any {
	if (Array.isArray(node)) return node.map(quiet)
	if (!node || typeof node !== 'object') return node
	if (node.type === 'broadcast') return { type: 'text', text: `@${node.range}` }
	if (node.type === 'usergroup') return { type: 'text', text: '@group' }
	if (node.type === 'mrkdwn') {
		return { ...node, text: node.text.replace(/<!(subteam\^)?([^>|]+)(\|[^>]*)?>/g, '@$2') }
	}
	return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, quiet(v)]))
}

// blocks a bot is allowed to repost without access to the original's files
function reusable(block: any) {
	if (block.type === 'image') return !!block.image_url
	if (block.type === 'section') return !block.accessory
	return ['rich_text', 'context', 'header', 'divider'].includes(block.type)
}

export function buildContent(attachment: SourceAttachment, isPublic: boolean): Content {
	if (isPublic && attachment.from_url) {
		return { kind: 'link', url: attachment.from_url, blocks: [] }
	}

	if (attachment.files?.length) return { kind: 'forward' }

	const original = attachment.message_blocks?.[0]?.message?.blocks ?? []
	let body: AnyBlock[]
	if (original.length && original.every(reusable)) {
		body = original.map(({ block_id, ...block }: any) => block as AnyBlock)
	} else if (attachment.text) {
		body = [{ type: 'section', text: { type: 'mrkdwn', text: attachment.text.slice(0, 3000) } }]
	} else {
		return { kind: 'forward' }
	}

	const author = `*${attachment.author_name ?? 'unknown'}*`
	const when = attachment.ts
		? ` <!date^${Math.floor(Number(attachment.ts))}^{date_short_pretty} at {time}|earlier>`
		: ''

	return {
		kind: 'copy',
		blocks: [
			{
				type: 'context',
				elements: [
					...(attachment.author_icon
						? [{ type: 'image' as const, image_url: attachment.author_icon, alt_text: 'author' }]
						: []),
					{ type: 'mrkdwn', text: author + when },
				],
			},
			// header, status line and buttons share the 50 block limit
			...(quiet(body) as AnyBlock[]).slice(0, 45),
		],
	}
}
