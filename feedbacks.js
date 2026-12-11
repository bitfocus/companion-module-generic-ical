module.exports = function (self) {
	self.setFeedbackDefinitions({
		eventActive: {
			name: 'Event Active',
			type: 'boolean',
			label: 'Event Status',
			defaultStyle: {
				bgcolor: 0xff0000,
				color: 0xffffff,
			},
			options: [],
			callback: () => {
				const now = new Date()

				for (const [, event] of self.events) {
					if (event.start <= now && event.end >= now) {
						return true
					}
				}
				return false
			},
		},
		eventWindow: {
			name: 'Event Time Window',
			type: 'boolean',
			label: 'Event Window Status',
			defaultStyle: {
				bgcolor: 0x00ff00,
				color: 0x000000,
			},
			options: [
				{
					type: 'number',
					label: 'Minutes Before',
					id: 'minutesBefore',
					default: 5,
					min: 0,
					max: 120,
				},
				{
					type: 'number',
					label: 'Minutes After',
					id: 'minutesAfter',
					default: 5,
					min: 0,
					max: 120,
				},
			],
			callback: (feedback) => {
				const now = new Date()
				const minutesBefore = feedback.options.minutesBefore || 5
				const minutesAfter = feedback.options.minutesAfter || 5

				for (const [, event] of self.events) {
					const beforeWindow = new Date(event.start.getTime() - minutesBefore * 60 * 1000)
					const afterWindow = new Date(event.end.getTime() + minutesAfter * 60 * 1000)

					if (
						(now >= beforeWindow && now <= event.start) ||
						(now >= event.start && now <= event.end) ||
						(now >= event.end && now <= afterWindow)
					) {
						return true
					}
				}
				return false
			},
		},
	})
}
