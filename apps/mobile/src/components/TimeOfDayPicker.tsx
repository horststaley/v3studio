import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import { Platform } from "react-native";

function pickerDate(value: string): Date {
  const [hours, minutes] = value.split(":").map(Number);
  // Native pickers read local hours, and 2000-01-01 has no DST change in any zone, unlike today.
  const time = new Date(2000, 0, 1);
  time.setHours(
    Number.isInteger(hours) ? (hours ?? 9) : 9,
    Number.isInteger(minutes) ? (minutes ?? 0) : 0,
    0,
    0,
  );
  return time;
}

/** The system's picker for a time of day such as "08:30": a wheel in place on iOS, a dialog on Android. */
export function TimeOfDayPicker(props: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onClose: () => void;
}) {
  return (
    <DateTimePicker
      value={pickerDate(props.value)}
      mode="time"
      display={Platform.OS === "ios" ? "spinner" : "default"}
      onDismiss={props.onClose}
      onValueChange={(_, selected) => {
        if (Platform.OS === "android") props.onClose();
        props.onChange(
          `${String(selected.getHours()).padStart(2, "0")}:${String(selected.getMinutes()).padStart(2, "0")}`,
        );
      }}
    />
  );
}
