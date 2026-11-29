"""First-name-only manager metadata shared by capture and publication."""


def first_name(value):
    if not isinstance(value, str):
        return None
    value = value.strip()
    if (not value or len(value) > 40 or not any(char.isalpha() for char in value)
            or not all(char.isalpha() or char in " '-." for char in value)):
        return None
    return value
