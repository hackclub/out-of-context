import type { AnyBlock } from '@slack/types'
import { app, userClient } from '.'
import { config } from '../config'
import {
	buildContent,
	isImage,
	resendable,
	type Content,
	type SourceAttachment,
	type SourceFile,
} from './content'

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

// downloaded as the user (who can see it) and uploaded as the bot (which posts it)
async function copyFile(file: SourceFile, share?: { channel_id: string; thread_ts: string }) {
	const download = await fetch(file.url_private!, {
		headers: {
			Authorization: `Bearer ${process.env.SLACK_XOXC_TOKEN}`,
			Cookie: `d=${encodeURIComponent(process.env.SLACK_XOXD_TOKEN)}`,
		},
	})
	if (!download.ok) throw new Error(`Downloading ${file.name} failed: ${download.status}`)
	const data = await download.arrayBuffer()

	const upload = (await app.request('files.getUploadURLExternal', {
		filename: file.name ?? 'file',
		length: data.byteLength,
	} as any)) as unknown as { upload_url: string; file_id: string }
	const sent = await fetch(upload.upload_url, { method: 'POST', body: data })
	if (!sent.ok) throw new Error(`Uploading ${file.name} failed: ${sent.status}`)
	await app.request('files.completeUploadExternal', {
		files: [{ id: upload.file_id }],
		...share,
	} as any)

	return upload.file_id
}

// a fresh upload can take a few seconds before blocks may refer to it
async function retryWhileProcessing<T>(send: () => Promise<T>) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await send()
		} catch (e) {
			if (attempt >= 5 || !String(e).includes('invalid_blocks')) throw e
			await new Promise((resolve) => setTimeout(resolve, attempt * 1000))
		}
	}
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
	const files = content.kind === 'copy' ? content.files : []
	let body = content.blocks as any[]
	if (files.some(isImage)) {
		const images = []
		for (const file of files.filter(isImage).slice(0, 10)) {
			const id = await copyFile(file)
			images.push({ type: 'image', slack_file: { id }, alt_text: file.name ?? 'image' })
		}
		body = [{ ...body[0], child_blocks: [...body[0].child_blocks, ...images] }]
	}

	const posted = (await retryWhileProcessing(() =>
		app.request('chat.postMessage', {
			channel,
			text: content.kind === 'link' ? `${params.text} ${content.url}` : params.text,
			blocks: JSON.stringify([header, ...body, ...(params.footer ?? [])]),
			unfurl_links: content.kind === 'link',
			unfurl_media: content.kind === 'link',
			metadata: params.metadata && JSON.stringify(params.metadata),
		} as any),
	)) as unknown as { channel: string; ts: string }

	for (const file of files.filter((f) => !isImage(f))) {
		await copyFile(file, { channel_id: posted.channel, thread_ts: posted.ts }).catch((e) =>
			console.error('Failed to attach file:', e),
		)
	}

	return posted
}

/**
 * Slack's own card for a private message. Only works when the user account can
 * see the original, and the post comes from that account instead of the bot.
 */
export async function shareNative(
	source: { channel: string; ts: string },
	destination: string,
	text: string,
	header: AnyBlock,
	metadata: Record<string, unknown>,
) {
	let posted: { channel: string; ts: string }
	try {
		posted = (await userClient.request('chat.shareMessage', {
			channel: source.channel,
			timestamp: source.ts,
			share_channel: destination,
			text,
		} as any)) as unknown as { channel: string; ts: string }
	} catch {
		return undefined
	}

	// it's posted by now, so a failed header edit must not post it a second time
	await userClient
		.request('chat.update', {
			channel: posted.channel,
			ts: posted.ts,
			blocks: JSON.stringify([header]),
			metadata: JSON.stringify(metadata),
		} as any)
		.catch((e) => console.error('Failed to set header on shared message:', e))

	return { channel: posted.channel, ts: posted.ts }
}

/** The copied message already on a review post, to keep when editing it. */
export async function getPreview(channel: string, ts: string): Promise<AnyBlock[]> {
	try {
		const history = (await userClient.request('conversations.history', {
			channel,
			latest: ts,
			inclusive: true,
			limit: 1,
		})) as any
		const blocks: any[] = history.messages?.[0]?.ts === ts ? history.messages[0].blocks : []
		return resendable(blocks.filter((b) => b.type === 'container'))
	} catch (e) {
		console.error('Failed to read review preview:', e)
		return []
	}
}

// a natively shared post belongs to the user account, so the bot can't delete it
export async function deletePosted(channel: string, ts: string) {
	try {
		await app.request('chat.delete', { channel, ts })
	} catch {
		await userClient.request('chat.delete', { channel, ts })
	}
}

export function originalLink(content: Content) {
	return content.kind === 'link' ? ` · <${content.url}|original>` : ''
}
