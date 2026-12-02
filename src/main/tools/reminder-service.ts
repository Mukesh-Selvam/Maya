import { ReminderSchema } from '../../shared/tools'
import type { Reminder } from '../../shared/tools'
import { LocalStore } from '../store/database'

export class ReminderService {
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly store: LocalStore,
    private readonly notify: (reminder: Reminder) => void,
    private readonly now: () => Date = () => new Date()
  ) {}

  start(): void {
    if (this.timer) return
    this.deliverDue()
    this.timer = setInterval(() => this.deliverDue(), 15_000)
  }

  stop(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }

  list(): Reminder[] {
    return this.store.listReminders().map((reminder) =>
      ReminderSchema.parse({
        id: reminder.id,
        taskId: reminder.taskId,
        title: reminder.title,
        remindAt: reminder.remindAt,
        status: reminder.status,
        createdAt: reminder.createdAt
      })
    )
  }

  cancel(reminderId: string): Reminder {
    this.store.cancelReminder(reminderId)
    const reminder = this.store.getReminder(reminderId)
    if (!reminder) throw new Error('The reminder was not found.')
    return ReminderSchema.parse({
      id: reminder.id,
      taskId: reminder.taskId,
      title: reminder.title,
      remindAt: reminder.remindAt,
      status: reminder.status,
      createdAt: reminder.createdAt
    })
  }

  private deliverDue(): void {
    const due = this.store.listDueReminders(this.now().toISOString())
    for (const reminder of due) {
      this.notify(
        ReminderSchema.parse({
          id: reminder.id,
          taskId: reminder.taskId,
          title: reminder.title,
          remindAt: reminder.remindAt,
          status: 'delivered',
          createdAt: reminder.createdAt
        })
      )
      this.store.markReminderDelivered(reminder.id)
    }
  }
}
