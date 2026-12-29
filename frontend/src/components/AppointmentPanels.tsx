export type AppointmentSlot = { start: string; end: string; label: string };
export type DoctorAvailability = { id: string; name: string; specialty: string; department: string; slots: AppointmentSlot[] };
export type AppointmentAvailability = { date: string; timeZone: string; doctors: DoctorAvailability[]; error?: string };
export type AppointmentChoice = { doctor: DoctorAvailability; slot: AppointmentSlot };
