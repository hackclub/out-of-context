import {
	actions,
	blocks,
	button,
	context,
	image,
	mrkdwn,
	R,
	richText,
	section,
	SlackWebAPIPlatformError,
	type ActionInstance,
	type App,
} from 'slack.ts'
import { config } from '../config'
import { logAudit } from '../queries/audit'
import { createBan, getActiveBan, liftActiveBans } from '../queries/bans'
import {
	approveSubmission,
	createSubmission,
	deleteSubmission,
	getSubmission,
	updateSubmissionStatus,
	type Submission,
} from '../queries/submissions'
import {
	createUser,
	getUser,
	isAdmin,
	isOptedOut,
	isSuperAdmin,
	setUserOptOut,
	setUserRole,
	setUserTrusted,
	type User,
} from '../queries/users'
import {
	deletePosted,
	forwardMessageFromUser,
	getContent,
	getPreview,
	originalLink,
	postContent,
	shareNative,
} from './operations'
import { BAN_CALLBACK_ID, banDurationExpiry, generateBanModal } from './views/ban-modal'
import { generateUserInspectBlocks } from './views/user-inspect'

export function attachListeners(app: App, userApp: App) {
	// someone sent a message
	userApp.on('message:normal', async (event) => {
		if ((event as any).channel_type !== 'im') return
		if (event.user === config.slack.userId) return

		let channel
		try {
			channel = await event.channel
		} catch (e) {
			if (e instanceof SlackWebAPIPlatformError && e.error === 'channel_not_found') {
				return
			} else {
				console.error('Error fetching channel:', e)
				return
			}
		}

		if (event.thread_ts) {
			// add a comment to the message?
		} else {
			// a new ooc message probably
			const attachment = event.attachments?.[0]
			if (!attachment?.is_msg_unfurl || !attachment.author_id) {
				return event.reply(
					`Please forward a message to me to send it to <#${config.slack.channelId}>. Copying the message link does not work!`,
				)
			}

			if (event.text || event.blocks) {
				return event.reply(
					`Please don\'t include any text in your forward. This makes it impossible for me to forward the message to <#${config.slack.channelId}>!`,
				)
			}

			if (attachment.author_id === event.user) {
				return event.reply("You can't OOC your own message!")
			}

			if (await isOptedOut(attachment.author_id)) {
				return event.reply('The author of this message has opted out of being OOCed.')
			}

			const ban = await getActiveBan(event.user)
			if (ban) {
				const until = ban.expiresAt
					? `until <!date^${Math.floor(ban.expiresAt.getTime() / 1000)}^{date_short_pretty} {time}|${ban.expiresAt.toISOString()}>`
					: 'permanently'
				return event.reply(
					`:no_entry: You are banned from submitting OOCs ${until}.\nReason: ${ban.reason}`,
				)
			}

			let submission, forwarded
			try {
				await createUser(event.user)
				submission = await createSubmission({
					originalMessageUser: attachment.author_id,
					forwardedChannelId: channel.id,
					forwardedMessageTs: event.ts,
					submitterId: event.user,
				})

				const buttonValue = JSON.stringify({ id: submission.id })
				const title = `OOC #${submission.id} submitted by <@${event.user}>`
				const buttons = actions(
					button('Approve').id('approve').value(buttonValue).style('primary'),
					button('Reject (not OOC)').id('reject_ooc').value(buttonValue),
					button('Reject (Explicit)').id('reject_explicit').value(buttonValue).style('danger'),
				)
				const content = await getContent(channel.id, event.ts)

				if (content.kind !== 'forward') {
					forwarded = await postContent(
						config.slack.reviewChannelId,
						content,
						blocks(section(mrkdwn(title + originalLink(content)).verbatim()))[0]!,
						{ text: title, footer: blocks(buttons) },
					).catch((e) => {
						console.error('Failed to copy message, forwarding instead:', e)
						return undefined
					})
				}

				if (!forwarded) {
					forwarded = await forwardMessageFromUser(
						channel.id,
						event.ts,
						config.slack.reviewChannelId,
						{
							blocks: blocks(
								richText(R.section(`OOC #${submission.id} submitted by `, R.user(event.user))),
							),
						},
					)
					await app
						.channel(forwarded.channel)
						.message(forwarded.ts)
						.edit({ blocks: blocks(section(mrkdwn(title).verbatim()), buttons) })
				}
			} catch (e) {
				if (submission) {
					deleteSubmission(submission.id).catch((e) =>
						console.error('Failed to delete failed submission:', e),
					)
				}
				console.error('Error submitting OOC', e)
				return event.reply('There was an error submitting your OOC. Please try again later.')
			}

			logAudit({
				action: 'submission.create',
				actorId: event.user,
				resourceType: 'submission',
				resourceId: submission.id,
				details: {
					originalMessageUser: attachment.author_id,
					originalMessageLink: attachment.from_url,
				},
			})

			await event.reply(
				`Your message has been staged as OOC #${submission.id}. It will be reviewed soon!`,
			)

			const submitter = (await getUser(event.user))!
			if (submitter?.isTrusted) {
				try {
					await approve(submission, forwarded.channel, forwarded.ts, 'USLACKBOT')
				} catch (e) {
					console.log('Failed to auto-approve submission:', e)
				}
			}
		}
	})

	async function approve(
		submission: Submission,
		reviewChannelId: string,
		reviewMessageTs: string,
		actorId: string,
	) {
		let postedChannelId, postedMessageTs
		try {
			const content = await getContent(submission.forwardedChannelId, submission.forwardedMessageTs)
			const mentions = `<@${submission.submitterId}> (<@${submission.originalMessageUser}>)`
			const header = blocks(
				context(
					image('user pfp').url(`https://cachet.dunkirk.sh/users/${submission.submitterId}/r`),
					mentions + originalLink(content),
				),
			)[0]!
			const metadata = {
				event_type: 'out_of_context_posted',
				event_payload: {
					id: submission.id,
					submitter: submission.submitterId,
					submittedAt: submission.createdAt,
				},
			}

			if (content.kind === 'copy' && content.source) {
				const shared = await shareNative(
					content.source,
					config.slack.channelId,
					mentions,
					header,
					metadata,
				)
				postedChannelId = shared?.channel
				postedMessageTs = shared?.ts
			}

			if (!postedChannelId && content.kind !== 'forward') {
				const posted = await postContent(config.slack.channelId, content, header, {
					text: mentions,
					metadata,
				}).catch((e) => {
					console.error('Failed to copy message, forwarding instead:', e)
					return undefined
				})
				postedChannelId = posted?.channel
				postedMessageTs = posted?.ts
			}

			if (!postedChannelId || !postedMessageTs) {
				;({ channel: postedChannelId, ts: postedMessageTs } = await forwardMessageFromUser(
					submission.forwardedChannelId,
					submission.forwardedMessageTs,
					config.slack.channelId,
					{ text: mentions },
				))
				await app
					.channel(postedChannelId)
					.message(postedMessageTs)
					.edit({ blocks: [header], metadata })
			}

			await app
				.channel(reviewChannelId)
				.message(reviewMessageTs)
				.edit({
					blocks: [
						...blocks(
							section(
								mrkdwn(
									`OOC #${submission.id} submitted by <@${submission.submitterId}> - :white_check_mark: approved by <@${actorId}>${originalLink(content)}`,
								).verbatim(),
							),
						),
						...(await getPreview(reviewChannelId, reviewMessageTs)),
					],
				})

			await approveSubmission(submission.id, postedChannelId, postedMessageTs)
		} catch (e) {
			if (postedChannelId && postedMessageTs) {
				deletePosted(postedChannelId, postedMessageTs).catch((e) =>
					console.error('Failed to delete failed approved OOC:', e),
				)
			}
			throw e
		}

		userApp
			.channel(submission.forwardedChannelId)
			.message(submission.forwardedMessageTs)
			.reply(`:white_check_mark: Your submission has been approved!`)
			.catch((e) => console.error('Failed to notify user for approval:', e))

		logAudit({
			action: 'submission.approve',
			actorId,
			resourceType: 'submission',
			resourceId: submission.id,
			details: { postedChannelId, postedMessageTs },
		})
	}

	userApp.on('action:button.approve', async (event) => {
		if (event.event.container.type !== 'message') return
		const userId = event.event.user.id
		if (!(await isAdmin(userId))) return
		const { id } = JSON.parse(event.value!) as { id: number }

		const submission = await getSubmission(id)
		if (!submission) {
			return event.respond
				.message({ ephemeral: true, text: 'Cannot find submission.' })
				.catch((e) => console.error('Failed to respond to failed approval:', e))
		}

		if (await isOptedOut(submission.originalMessageUser)) {
			return event.respond
				.message({
					ephemeral: true,
					text: 'The author of this message has opted out of being OOCed. Please reject it instead.',
				})
				.catch((e) => console.error('Failed to respond to failed approval:', e))
		}

		try {
			await approve(
				submission,
				event.event.container.channel_id,
				event.event.container.message_ts,
				userId,
			)
		} catch (e) {
			console.error('Failed to approve OOC:', e)
			return event.respond
				.message({ ephemeral: true, text: 'Failed to approve OOC. Please try again later.' })
				.catch((e) => console.error('Failed to respond to failed approval:', e))
		}
	})

	async function reject(
		event: ActionInstance,
		id: number,
		status: 'REJECTED_NOT_OOC' | 'REJECTED_EXPLICIT',
		message: string,
	) {
		if (event.event.container.type !== 'message') return

		const submission = await getSubmission(id)
		if (!submission) {
			return event.respond
				.message({ ephemeral: true, text: 'Cannot find submission.' })
				.catch((e) => console.error('Failed to respond to failed OOC rejection:', e))
		}

		try {
			await userApp
				.channel(submission.forwardedChannelId)
				.message(submission.forwardedMessageTs)
				.reply(message)

			const content = await getContent(
				submission.forwardedChannelId,
				submission.forwardedMessageTs,
			).catch(() => undefined)

			await app
				.channel(event.event.container.channel_id)
				.message(event.event.container.message_ts)
				.edit({
					blocks: [
						...blocks(
							section(
								mrkdwn(
									`OOC #${submission.id} submitted by <@${submission.submitterId}> - :x: rejected (${status.split('_').slice(1).join(' ').toLowerCase()}) by <@${event.event.user.id}>${content ? originalLink(content) : ''}`,
								).verbatim(),
							),
						),
						...(await getPreview(
							event.event.container.channel_id,
							event.event.container.message_ts,
						)),
					],
				})

			await updateSubmissionStatus(id, status)
		} catch (e) {
			console.error('Failed to reject OOC:', e)
		}
	}

	userApp.on('action:button.reject_ooc', async (event) => {
		if (event.event.container.type !== 'message') return
		const userId = event.event.user.id
		if (!(await isAdmin(userId))) return
		const { id } = JSON.parse(event.value!) as { id: number }

		await reject(
			event,
			id,
			'REJECTED_NOT_OOC',
			`:x: Your submission has been rejected because it is not suitable for the <#${config.slack.channelId}> channel.`,
		)

		logAudit({
			action: 'submission.reject_ooc',
			actorId: userId,
			resourceType: 'submission',
			resourceId: id,
		})
	})

	userApp.on('action:button.reject_explicit', async (event) => {
		if (event.event.container.type !== 'message') return
		const userId = event.event.user.id
		if (!(await isAdmin(userId))) return
		const { id } = JSON.parse(event.value!) as { id: number }

		await reject(
			event,
			id,
			'REJECTED_EXPLICIT',
			`:x: Your submission has been rejected because it doesn't comply with the rules on explicit content.`,
		)

		logAudit({
			action: 'submission.reject_explicit',
			actorId: userId,
			resourceType: 'submission',
			resourceId: id,
		})
	})

	// user inspect command

	userApp.on(`/${config.slack.commandPrefix}ooc-user`, async (event) => {
		if (!(await isAdmin(event.user_id))) {
			return event.respond
				.message({ ephemeral: true, text: 'Only admins can use this command.' })
				.catch(() => {})
		}

		const userId = event.text.trim().match(/<@([UW][0-9A-Z]+)(?:\|.*)?>/)?.[1]
		const user = userId ? ((await createUser(userId)) || (await getUser(userId)))! : undefined

		try {
			await event.respond.message({
				ephemeral: true,
				blocks: await generateUserInspectBlocks(user),
			})
		} catch (e) {
			console.error('Failed to respond to /ooc-user command:', e)
		}
	})

	userApp.on('action:button.admin_set_trusted', async (event) => {
		if (!(await isAdmin(event.event.user.id))) return

		const { id, isTrusted } = JSON.parse(event.value!) as { id: string; isTrusted: boolean }

		try {
			const user = await setUserTrusted(id, isTrusted)
			if (!user) return

			logAudit({
				action: 'user.set_trusted',
				actorId: event.event.user.id,
				resourceType: 'user',
				resourceId: id,
				details: { isTrusted },
			})

			await event.respond.edit({
				ephemeral: true,
				blocks: await generateUserInspectBlocks(user),
			})
		} catch (e) {
			console.error('Failed to respond to set trusted button:', e)
		}
	})

	userApp.on('action:button.admin_set_optout', async (event) => {
		if (!(await isAdmin(event.event.user.id))) return

		const { id, optedOut } = JSON.parse(event.value!) as { id: string; optedOut: boolean }

		try {
			const user = await setUserOptOut(id, optedOut)
			if (!user) return

			logAudit({
				action: 'user.set_opted_out',
				actorId: event.event.user.id,
				resourceType: 'user',
				resourceId: id,
				details: { optedOut },
			})

			await event.respond.edit({
				ephemeral: true,
				blocks: await generateUserInspectBlocks(user),
			})
		} catch (e) {
			console.error('Failed to respond to set optout button:', e)
		}
	})

	userApp.on('action:static_select.admin_set_role', async (event) => {
		if (!(await isSuperAdmin(event.event.user.id))) {
			return event.respond.message({
				ephemeral: true,
				text: `Only super admins can change roles of other users.`,
			})
		}

		const { id, role } = JSON.parse(event.selected_option.value!) as {
			id: string
			role: User['role']
		}

		try {
			const user = await setUserRole(id, role)
			if (!user) return

			logAudit({
				action: 'user.set_role',
				actorId: event.event.user.id,
				resourceType: 'user',
				resourceId: id,
				details: { role },
			})

			await event.respond.edit({
				ephemeral: true,
				blocks: await generateUserInspectBlocks(user),
			})
		} catch (e) {
			console.error('Failed to respond to set role select menu:', e)
		}
	})

	userApp.on('action:button.admin_ban_user', async (event) => {
		if (!(await isSuperAdmin(event.event.user.id))) {
			return event.respond.message({
				ephemeral: true,
				text: 'Only super admins can ban users.',
			})
		}

		const { id } = JSON.parse(event.value!) as { id: string }

		try {
			await event.respond.modal(generateBanModal(id))
		} catch (e) {
			console.error('Failed to open ban modal:', e)
		}
	})

	userApp.on(`submit.${BAN_CALLBACK_ID}`, async (event) => {
		if (!(await isSuperAdmin(event.user.id))) return

		const userId = event.view.private_metadata
		const values = event.values as any
		const durationValue = values.duration_block?.duration?.selected_option?.value as
			string | undefined
		const reason = (values.reason_block?.reason?.value as string | undefined)?.trim()

		if (!durationValue || !reason) return

		const expiresAt = banDurationExpiry(durationValue)

		try {
			await createBan({ userId, reason, expiresAt })

			logAudit({
				action: 'user.ban',
				actorId: event.user.id,
				resourceType: 'user',
				resourceId: userId,
				details: { reason, expiresAt },
			})
		} catch (e) {
			console.error('Failed to ban user:', e)
		}
	})

	userApp.on('action:button.admin_unban_user', async (event) => {
		if (!(await isSuperAdmin(event.event.user.id))) {
			return event.respond.message({
				ephemeral: true,
				text: 'Only super admins can unban users.',
			})
		}

		const { id } = JSON.parse(event.value!) as { id: string }

		try {
			const lifted = await liftActiveBans(id)
			if (lifted === 0) return

			logAudit({
				action: 'user.unban',
				actorId: event.event.user.id,
				resourceType: 'user',
				resourceId: id,
				details: { lifted },
			})

			const user = await getUser(id)
			await event.respond.edit({
				ephemeral: true,
				blocks: await generateUserInspectBlocks(user),
			})
		} catch (e) {
			console.error('Failed to unban user:', e)
		}
	})

	userApp.on('action:users_select.admin_inspect_user', async (event) => {
		if (!(await isAdmin(event.event.user.id))) return

		const userId = event.selected_user
		const user = ((await createUser(userId)) || (await getUser(userId)))!

		try {
			await event.respond.edit({
				ephemeral: true,
				blocks: await generateUserInspectBlocks(user),
			})
		} catch (e) {
			console.error('Failed to respond to selecting user to inspect:', e)
		}
	})
}
