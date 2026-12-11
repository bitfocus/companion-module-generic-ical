const { InstanceBase, Regex, runEntrypoint, InstanceStatus } = require('@companion-module/base')
const UpgradeScripts = require('./upgrades')
const UpdateActions = require('./actions')
const UpdateFeedbacks = require('./feedbacks')
const UpdateVariableDefinitions = require('./variables')
const ical = require('node-ical')
const schedule = require('node-schedule')

const FETCH_TIMEOUT_MS = 60 * 1000

class ModuleInstance extends InstanceBase {
	constructor(internal) {
		super(internal)
		this.scheduleJobs = new Map()
		this.events = new Map()
		this.refreshCalendarInterval = null
		this.activeCheckInterval = null
		this.isRefreshing = false
		this.destroyed = false
		// Bumped whenever the config changes (or on destroy) so a fetch started under an older config is discarded
		this.configGeneration = 0
	}

	async init(config) {
		this.config = config
		this.updateActions()
		this.updateFeedbacks()
		this.updateVariableDefinitions()

		this.startFeed()

		// Start checking for active events periodically
		this.startActiveEventCheck()
	}

	startFeed() {
		if (!this.config.icalUrl) {
			if (this.refreshCalendarInterval) {
				clearInterval(this.refreshCalendarInterval)
				this.refreshCalendarInterval = null
			}
			this.updateStatus(InstanceStatus.BadConfig, 'No iCal URL provided')
			return
		}

		// Not awaited: Companion times out init() and configUpdated(), and a slow feed can exceed that.
		// The interval starts first so a failed or hung fetch is retried on the next tick.
		this.updateStatus(InstanceStatus.Connecting)
		this.startRefreshCalendarInterval()
		void this.setupIcalFeed()
	}

	async destroy() {
		this.log('debug', 'destroy')
		this.destroyed = true
		this.configGeneration++
		// Cancel all scheduled jobs
		for (const job of this.scheduleJobs.values()) {
			job.cancel()
		}
		this.scheduleJobs.clear()
		this.events.clear()

		// Clear the active event check interval
		if (this.activeCheckInterval) {
			clearInterval(this.activeCheckInterval)
			this.activeCheckInterval = null
		}
		if (this.refreshCalendarInterval) {
			clearInterval(this.refreshCalendarInterval)
			this.refreshCalendarInterval = null
		}
	}

	startRefreshCalendarInterval() {
		// Clear any existing interval
		if (this.refreshCalendarInterval) {
			clearInterval(this.refreshCalendarInterval)
		}

		// Clamp the configured interval into a sane range. Without this an invalid
		// value (undefined, NaN, 0, negative) turns setInterval into a tight loop
		// that would hammer the calendar feed.
		const refreshMinutes = Math.max(1, Math.min(1440, parseInt(this.config.refreshInterval) || 15))
		this.log('debug', `Refreshing feed every ${refreshMinutes} minutes`)

		this.refreshCalendarInterval = setInterval(
			async () => {
				this.log('debug', 'Refreshing iCal feed...')
				try {
					await this.setupIcalFeed()
				} catch (error) {
					this.log('error', `Error refreshing calendar: ${error.toString()}`)
				}
			},
			refreshMinutes * 60 * 1000,
		)
	}

	startActiveEventCheck() {
		// Clear any existing interval
		if (this.activeCheckInterval) {
			clearInterval(this.activeCheckInterval)
		}

		// Check every 30 seconds for active events and update feedback
		this.activeCheckInterval = setInterval(() => {
			this.checkFeedbackState()
			this.updateEventVariables()
		}, 30000) // 30 seconds

		// Initial check
		this.checkFeedbackState()
		this.updateEventVariables()
	}

	checkFeedbackState() {
		// This will trigger all feedback to be recalculated
		this.checkFeedbacks('eventActive')
		this.checkFeedbacks('eventWindow')
	}

	formatEventDateTime(date) {
		if (!date) return { date: '', time: '' }

		const year = date.getFullYear()
		const month = String(date.getMonth() + 1).padStart(2, '0')
		const day = String(date.getDate()).padStart(2, '0')
		const dateStr = `${year}-${month}-${day}`

		const hours = String(date.getHours()).padStart(2, '0')
		const minutes = String(date.getMinutes()).padStart(2, '0')
		const timeStr = `${hours}:${minutes}`

		return { date: dateStr, time: timeStr }
	}

	updateEventVariables() {
		this.log('debug', '=== Updating Variables ===')
		const now = new Date()
		let currentEvent = null
		let nextEvent = null

		// Find current and next events
		for (const [, event] of this.events) {
			// Check for current event
			if (event.start <= now && event.end >= now) {
				currentEvent = event
				this.log('debug', `Found current event: "${event.summary || 'Untitled'}"`)
			}
			// Check for next event
			else if (event.start > now) {
				if (!nextEvent || event.start < nextEvent.start) {
					nextEvent = event
					this.log('debug', `Found next event: "${event.summary || 'Untitled'}"`)
				}
			}
		}

		// Update current event variables
		const variables = {
			event_name: 'Nothing Scheduled',
			event_start_date: '',
			event_start_time: '',
			event_end_date: '',
			event_end_time: '',
			next_event_name: '',
			next_event_start_date: '',
			next_event_start_time: '',
			next_event_end_date: '',
			next_event_end_time: '',
		}

		if (currentEvent) {
			const startDateTime = this.formatEventDateTime(currentEvent.start)
			const endDateTime = this.formatEventDateTime(currentEvent.end)

			variables.event_name = currentEvent.summary || ''
			variables.event_start_date = startDateTime.date
			variables.event_start_time = startDateTime.time
			variables.event_end_date = endDateTime.date
			variables.event_end_time = endDateTime.time

			this.log('debug', 'Current event details:')
			this.log('debug', `  Name: ${variables.event_name}`)
			this.log('debug', `  Start: ${variables.event_start_date} ${variables.event_start_time}`)
			this.log('debug', `  End: ${variables.event_end_date} ${variables.event_end_time}`)
		} else {
			this.log('debug', 'No current event active')
		}

		if (nextEvent) {
			const startDateTime = this.formatEventDateTime(nextEvent.start)
			const endDateTime = this.formatEventDateTime(nextEvent.end)

			variables.next_event_name = nextEvent.summary || ''
			variables.next_event_start_date = startDateTime.date
			variables.next_event_start_time = startDateTime.time
			variables.next_event_end_date = endDateTime.date
			variables.next_event_end_time = endDateTime.time

			this.log('debug', 'Next event details:')
			this.log('debug', `  Name: ${variables.next_event_name}`)
			this.log('debug', `  Start: ${variables.next_event_start_date} ${variables.next_event_start_time}`)
			this.log('debug', `  End: ${variables.next_event_end_date} ${variables.next_event_end_time}`)
		} else {
			this.log('debug', 'No next event scheduled')
		}

		this.setVariableValues(variables)
		this.log('debug', '=== Variables Updated ===')
	}

	getNextOccurrence(event, now) {
		if (!event.rrule) return null

		// Helper function to check if a date is overridden
		const isDateOverridden = (date) => {
			// Check if this date has been overridden by a recurrence exception
			if (event.recurrences) {
				for (const r of Object.values(event.recurrences)) {
					if (r.recurrenceid && r.recurrenceid.getTime() === date.getTime()) {
						return true
					}
				}
			}

			// Check if this date is excluded (EXDATE)
			if (event.exdate) {
				for (const ex of Object.values(event.exdate)) {
					if (ex instanceof Date && ex.getTime() === date.getTime()) {
						return true
					}
				}
			}

			return false
		}

		// Helper function to apply timezone conversion if needed
		const applyTimezoneConversion = (date) => {
			if (event.rrule.origOptions && event.rrule.origOptions.tzid) {
				return new Date(
					date.getUTCFullYear(),
					date.getUTCMonth(),
					date.getUTCDate(),
					date.getUTCHours(),
					date.getUTCMinutes(),
					date.getUTCSeconds(),
				)
			}
			return date
		}

		// Use between() to find all occurrences from start of today to end of today
		const startOfToday = new Date(now)
		startOfToday.setHours(0, 0, 0, 0)
		const endOfToday = new Date(now)
		endOfToday.setHours(23, 59, 59, 999)

		const todayOccurrences = event.rrule.between(startOfToday, endOfToday, true)

		// Check today's occurrences - prefer ones that haven't ended yet
		for (const candidate of todayOccurrences) {
			const dateToCheck = applyTimezoneConversion(candidate)
			const duration = event.end.getTime() - event.start.getTime()
			const endTime = dateToCheck.getTime() + duration

			// Use this occurrence if it hasn't ended yet and isn't overridden
			if (endTime > now.getTime() && !isDateOverridden(dateToCheck)) {
				return {
					...event,
					uid: `${event.uid}_${dateToCheck.getTime()}`,
					start: dateToCheck,
					end: new Date(endTime),
					recurrence: true,
					originalEvent: event,
				}
			}
		}

		// If no valid occurrence today, get the next one after now
		let nextDate = event.rrule.after(now)

		// Loop to find a valid occurrence that hasn't been overridden
		while (nextDate) {
			nextDate = applyTimezoneConversion(nextDate)

			if (!isDateOverridden(nextDate)) {
				// Found a valid, non-overridden occurrence
				break
			}

			nextDate = event.rrule.after(nextDate)
		}

		if (!nextDate) return null

		// Create a new event instance for this occurrence
		const duration = event.end.getTime() - event.start.getTime()
		return {
			...event,
			uid: `${event.uid}_${nextDate.getTime()}`,
			start: nextDate,
			end: new Date(nextDate.getTime() + duration),
			recurrence: true,
			originalEvent: event,
		}
	}

	addEventAndSchedule(event, now) {
		this.events.set(event.uid, event)

		// Default window times (used for scheduling checks)
		const defaultWindowBefore = 5 * 60 * 1000 // 5 minutes in milliseconds
		const defaultWindowAfter = 5 * 60 * 1000 // 5 minutes in milliseconds

		// Schedule window start check
		const windowStartTime = new Date(event.start.getTime() - defaultWindowBefore)
		const windowEndTime = new Date(event.end.getTime() + defaultWindowAfter)

		if (windowStartTime > now) {
			const windowStartJob = schedule.scheduleJob(windowStartTime, () => {
				this.checkFeedbackState()
			})
			this.scheduleJobs.set(`window_start_${event.uid}`, windowStartJob)
		}

		// Schedule window end check
		if (windowEndTime > now) {
			const windowEndJob = schedule.scheduleJob(windowEndTime, () => {
				this.checkFeedbackState()
			})
			this.scheduleJobs.set(`window_end_${event.uid}`, windowEndJob)
		}

		// Schedule start action
		if (event.start > now) {
			const startJob = schedule.scheduleJob(event.start, () => {
				this.handleEventStart(event)
				this.checkFeedbackState()
				this.updateEventVariables()

				// If this is a recurring event, schedule the next occurrence
				// Use current time (not the stale 'now' from when event was added)
				if (event.recurrence && event.originalEvent) {
					const currentTime = new Date()
					const nextOccurrence = this.getNextOccurrence(event.originalEvent, currentTime)
					if (nextOccurrence) {
						this.addEventAndSchedule(nextOccurrence, currentTime)
					}
				}
			})
			this.scheduleJobs.set(`start_${event.uid}`, startJob)
		}

		// Schedule end action
		if (event.end > now) {
			const endJob = schedule.scheduleJob(event.end, () => {
				this.handleEventEnd(event)
			})
			this.scheduleJobs.set(`end_${event.uid}`, endJob)
		}
	}

	async configUpdated(config) {
		this.config = config
		this.configGeneration++
		// Reset and reload events when config changes
		for (const job of this.scheduleJobs.values()) {
			job.cancel()
		}
		this.scheduleJobs.clear()
		this.events.clear()

		this.startFeed()
		this.startActiveEventCheck()
	}

	async setupIcalFeed() {
		// Prevent overlapping refresh calls
		if (this.isRefreshing) {
			this.log('debug', 'Calendar refresh already in progress, skipping...')
			return
		}

		this.isRefreshing = true
		const generation = this.configGeneration
		try {
			// Convert webcal:// to https://
			const feedUrl = this.config.icalUrl.replace(/^webcal:\/\//i, 'https://')
			this.log('debug', `Fetching calendar from: ${feedUrl}`)

			let events
			try {
				events = await this.fetchCalendar(feedUrl)
			} catch (error) {
				if (generation !== this.configGeneration) return
				this.log('error', 'Failed to fetch iCal feed: ' + error.toString())
				this.updateStatus(InstanceStatus.ConnectionFailure, error.toString())
				return
			}
			if (generation !== this.configGeneration) {
				this.log('debug', 'Discarding calendar fetched for an outdated config')
				return
			}

			// Clean up existing events and jobs before processing new ones
			for (const job of this.scheduleJobs.values()) {
				job.cancel()
			}
			this.scheduleJobs.clear()
			this.events.clear()

			const now = new Date()

			for (const [, event] of Object.entries(events)) {
				if (event.type !== 'VEVENT') continue

				// Handle recurrences (exceptions)
				if (event.recurrences) {
					for (const recurrence of Object.values(event.recurrences)) {
						if (recurrence.type !== 'VEVENT') continue
						if (recurrence.end < now) continue

						recurrence.originalEvent = event
						// Exceptions share the same UID as the original event, so they overwrite each other in the map.
						// We must give them a unique UID.
						if (recurrence.recurrenceid) {
							recurrence.uid = `${recurrence.uid}_${recurrence.recurrenceid.getTime()}`
						}
						this.addEventAndSchedule(recurrence, now)
					}
				}

				// For recurring events, get the next occurrence
				if (event.rrule) {
					const nextOccurrence = this.getNextOccurrence(event, now)
					if (nextOccurrence) {
						this.addEventAndSchedule(nextOccurrence, now)
					}
					continue
				}

				// Skip past events
				if (event.end < now) continue

				// Handle regular events
				this.addEventAndSchedule(event, now)
			}

			// Update variables and feedback state after loading events
			this.updateEventVariables()
			this.checkFeedbackState()
			this.updateStatus(InstanceStatus.Ok)
		} catch (error) {
			if (generation !== this.configGeneration) return
			this.log('error', 'Failed to process iCal feed: ' + error.toString())
			this.updateStatus(InstanceStatus.UnknownError, error.toString())
		} finally {
			this.isRefreshing = false
			// A refresh requested while this one was running was skipped; if it was for a newer config, run it now
			if (generation !== this.configGeneration && !this.destroyed && this.config.icalUrl) {
				void this.setupIcalFeed()
			}
		}
	}

	// node-ical has no timeout of its own; without one a hung request would block every later refresh
	fetchCalendar(url) {
		let timer
		const timeout = new Promise((_, reject) => {
			timer = setTimeout(
				() => reject(new Error(`Timed out after ${FETCH_TIMEOUT_MS / 1000}s fetching calendar`)),
				FETCH_TIMEOUT_MS,
			)
		})
		return Promise.race([ical.fromURL(url), timeout]).finally(() => clearTimeout(timer))
	}

	handleEventStart(event) {
		this.log('info', `Event started: ${event.summary}`)
		this.updateEventVariables()
		this.checkFeedbackState()
	}

	handleEventEnd(event) {
		this.log('info', `Event ended: ${event.summary}`)
		this.updateEventVariables()
		this.checkFeedbackState()
	}

	getConfigFields() {
		return [
			{
				type: 'textinput',
				id: 'icalUrl',
				label: 'iCal Feed URL',
				description: 'iCal Feed URL (supports webcal:// or https://)',
				width: 12,
				regex: Regex.URL,
			},
			{
				type: 'number',
				id: 'refreshInterval',
				label: 'Refresh Interval',
				description: 'How often to check for calendar updates in minutes',
				width: 6,
				min: 1,
				max: 1440,
				default: 15,
			},
		]
	}

	updateActions() {
		UpdateActions(this)
	}

	updateFeedbacks() {
		UpdateFeedbacks(this)
	}

	updateVariableDefinitions() {
		UpdateVariableDefinitions(this)
	}
}

runEntrypoint(ModuleInstance, UpgradeScripts)
