import type { AnyBlock } from '@slack/types'
import { app, userClient } from '.'
import { config } from '../config'
import { buildContent, type Content, type SourceAttachment } from './content'

let userBotDm: string | null = null

export async function getUserBotDM() {
	return userBotDm || (userBotDm = (await app.user(config.slack.userId).im()).id)
}

export async function forwardMessageFromUser(
	sourceChannel: string,
	sourceTs: string,
	destinationChannel: string,
	params?: { text?: string; blocks?: AnyBlock[]; username?: string; icon_url?: string },
) {
	const dm = await getUserBotDM()

	const result = await userClient.request('chat.shareMessage', {
		channel: sourceChannel,
		timestamp: sourceTs,
		share_channel: dm,
	})

	return app.request('chat.shareMessage', {
		channel: dm,
		timestamp: result.ts,
		share_channel: destinationChannel,
		...{ ...params, blocks: params?.blocks ? JSON.stringify(params.blocks) : undefined },
	})
}

// reads the forward the submitter sent us and decides how to show it
export async function getContent(dmChannel: string, dmTs: string): Promise<Content> {
	const history = (await userClient.request('conversations.history', {
		channel: dmChannel,
		latest: dmTs,
		inclusive: true,
		limit: 1,
	})) as any
	const message = history.messages?.[0]
	const attachment: SourceAttachment | undefined =
		message?.ts === dmTs ? message.attachments?.[0] : undefined
	if (!attachment) throw new Error(`Forwarded message ${dmChannel}/${dmTs} is gone`)

	let isPublic = false
	try {
		const info = (await userClient.request('conversations.info', {
			channel: attachment.channel_id!,
		})) as any
		isPublic = !!info.channel?.is_channel && !info.channel.is_private
	} catch {
		// not visible to the user account, so treat it as private
	}

	return buildContent(attachment, isPublic)
}

/**
 * Posts `header` (which must mention the source link when there is one) followed
 * by the message, without ever forwarding a forward.
 */
export async function postContent(
	channel: string,
	content: Exclude<Content, { kind: 'forward' }>,
	header: AnyBlock,
	params: { text: string; footer?: AnyBlock[]; metadata?: Record<string, unknown> },
) {
	return (await app.request('chat.postMessage', {
		channel,
		text: content.kind === 'link' ? `${params.text} ${content.url}` : params.text,
		blocks: JSON.stringify([header, ...content.blocks, ...(params.footer ?? [])]),
		unfurl_links: content.kind === 'link',
		unfurl_media: content.kind === 'link',
		metadata: params.metadata && JSON.stringify(params.metadata),
	} as any)) as unknown as { channel: string; ts: string }
}

export function originalLink(content: Content) {
	return content.kind === 'link' ? ` · <${content.url}|original>` : ''
}
