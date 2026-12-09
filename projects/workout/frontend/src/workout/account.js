let accountId;

export function setWorkoutAccount(id) {
  accountId = id;
}

export function getWorkoutAccount() {
  return accountId;
}

export function workoutStorageKey(key) {
  return `workout:${accountId ?? "signed-out"}:${key}`;
}
