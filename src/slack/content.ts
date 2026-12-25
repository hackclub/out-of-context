// Forwarding a forward puts the real message two levels deep, which Slack on
// mobile shows as an empty "From a private conversation" card. Everything here
// keeps the message at most one level deep.
import type { AnyBlock } from '@slack/types'
import type { Attachment } from '../../node_modules/slack.ts/src/api/types/message'

export type SourceFile = {
	name?: string
	mimetype?: string
	url_private?: string
}

export type SourceAttachment = Attachment & {
	files?: SourceFile[]
	message_blocks?: { message?: { blocks?: AnyBlock[] } }[]
}

export type Content =
	// public channel: Slack unfurls the permalink itself, files and all
	| { kind: 'link'; url: string; blocks: AnyBlock[] }
	// private channel or DM: the bot can't see it, so rebuild it from the forward.
	// `blocks` is a single container; files get re-uploaded into it when posting
	| {
			kind: 'copy'
			blocks: AnyBlock[]
			files: SourceFile[]
			// where the original is, in case the user account can share it itself
			source?: { channel: string; ts: string }
	  }
	// private with nothing we can rebuild: keep forwarding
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

export const isImage = (file: SourceFile) => /^image\/(png|jpe?g|gif)$/.test(file.mimetype ?? '')

export function buildContent(attachment: SourceAttachment, isPublic: boolean): Content {
	if (isPublic && attachment.from_url) {
		return { kind: 'link', url: attachment.from_url, blocks: [] }
	}

	const files = attachment.files ?? []
	// deleted or externally hosted files can't be downloaded
	if (files.some((f) => !f.url_private)) return { kind: 'forward' }

	const original: any[] = attachment.message_blocks?.[0]?.message?.blocks ?? []
	let body: any[] = []
	if (original.length && original.every(reusable)) {
		body = original.map(({ block_id, ...block }) => block)
	} else if (attachment.text) {
		body = [{ type: 'section', text: { type: 'mrkdwn', text: attachment.text.slice(0, 3000) } }]
	}

	const others = files.filter((f) => !isImage(f))
	if (others.length) {
		const names = others.map((f) => f.name ?? 'file').join(', ')
		body.push({
			type: 'context',
			elements: [{ type: 'plain_text', text: `📎 ${names} (in thread)` }],
		})
	}
	if (!body.length && !files.length) return { kind: 'forward' }

	const bold = { bold: true }
	const name = attachment.author_name ?? 'unknown'
	// a link opens their profile without pinging them the way a mention would
	const title: any[] = [
		attachment.author_id
			? {
					type: 'link',
					url: `https://hackclub.slack.com/team/${attachment.author_id}`,
					text: name,
					style: bold,
				}
			: { type: 'text', text: name, style: bold },
	]
	if (attachment.ts) {
		title.push(
			{ type: 'text', text: '  ' },
			{
				type: 'date',
				timestamp: Math.floor(Number(attachment.ts)),
				format: '{date_short_pretty} at {time}',
				// jumps to the original, for those who can see it
				...(attachment.from_url && { url: attachment.from_url }),
			},
		)
	}

	const channel = attachment.channel_id
	const container = {
		type: 'container',
		...(attachment.author_icon && {
			icon: { type: 'image', image_url: attachment.author_icon, alt_text: 'author' },
		}),
		rich_text_title: {
			type: 'rich_text',
			elements: [{ type: 'rich_text_section', elements: title }],
		},
		subtitle: {
			type: 'mrkdwn',
			text:
				!channel || channel.startsWith('D') ? 'From a direct message' : `Posted in <#${channel}>`,
		},
		// containers hold 10 blocks, and each image takes one
		child_blocks: (quiet(body) as any[]).slice(0, Math.max(0, 10 - files.filter(isImage).length)),
	}

	return {
		kind: 'copy',
		blocks: [container as unknown as AnyBlock],
		files,
		...(channel && attachment.ts && { source: { channel, ts: attachment.ts } }),
	}
}

/** Makes blocks read back from Slack acceptable to send again. */
export function resendable(node: any): any {
	if (Array.isArray(node)) return node.map(resendable)
	if (!node || typeof node !== 'object') return node
	if (node.type === 'image') {
		return {
			type: 'image',
			alt_text: node.alt_text,
			...(node.slack_file
				? { slack_file: { id: node.slack_file.id } }
				: { image_url: node.image_url }),
		}
	}
	return Object.fromEntries(
		Object.entries(node)
			// Slack adds a plain `title` of its own to containers, which it then rejects
			.filter(([k]) => k !== 'block_id' && !(k === 'title' && node.rich_text_title))
			.map(([k, v]) => [k, resendable(v)]),
	)
}
