import React, { useRef, useState } from "react"
import { Mail } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Radio, RadioGroup } from "@/components/ui/radio"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"

const RECORD_TYPES = [
  { value: "round", label: "Round" },
  { value: "rematch", label: "Rematch" },
  { value: "tournament", label: "Tiny tournament" },
]

export default function DesignForm({ toaster }) {
  const nameRef = useRef(null)
  const emailRef = useRef(null)
  const [name, setName] = useState("")
  const [email, setEmail] = useState("")
  const [kind, setKind] = useState("")
  const [note, setNote] = useState("")
  const [mood, setMood] = useState("steady")
  const [shareNote, setShareNote] = useState(true)
  const [understood, setUnderstood] = useState(false)
  const [errors, setErrors] = useState({})
  const [status, setStatus] = useState("")

  function clearError(key) {
    setErrors((current) => {
      if (!current[key]) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }

  function handleSubmit(event) {
    event.preventDefault()
    const nextErrors = {}
    const emailEl = emailRef.current

    if (!name.trim()) nextErrors.name = "Add a name before continuing."
    if (!email.trim() || (emailEl && !emailEl.validity.valid)) {
      nextErrors.email = "Use an email like hello@example.com."
    }
    if (!kind) nextErrors.kind = "Choose one small record type."
    if (!understood) nextErrors.understood = "Check this before continuing."

    setErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) {
      setStatus("A few small details need your attention.")
      if (nextErrors.name) nameRef.current?.focus()
      else if (nextErrors.email) emailRef.current?.focus()
      return
    }

    setStatus("Confirmed locally — demo record ready; nothing was sent.")
    toaster?.("Saved locally — nothing was sent.", { type: "success" })
  }

  return (
    <form className="grid max-w-2xl min-w-0 gap-5" onSubmit={handleSubmit} noValidate>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field name="name" invalid={Boolean(errors.name)} data-agent-secret>
          <FieldLabel>Your name</FieldLabel>
          <Input
            ref={nameRef}
            autoComplete="name"
            required
            value={name}
            placeholder="Mina"
            onValueChange={(value) => {
              setName(value)
              clearError("name")
              setStatus("")
            }}
          />
          {errors.name ? (
            <FieldError match>{errors.name}</FieldError>
          ) : (
            <FieldDescription>A local sample player name (redacted from agent snapshots).</FieldDescription>
          )}
        </Field>

        <Field name="email" invalid={Boolean(errors.email)} data-agent-secret>
          <FieldLabel>Email</FieldLabel>
          <Input
            ref={emailRef}
            type="email"
            autoComplete="email"
            spellCheck={false}
            required
            value={email}
            placeholder="mina@example.com"
            onValueChange={(value) => {
              setEmail(value)
              clearError("email")
              setStatus("")
            }}
          />
          {errors.email ? (
            <FieldError match>{errors.email}</FieldError>
          ) : (
            <FieldDescription>Protected with data-agent-secret.</FieldDescription>
          )}
        </Field>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field name="kind" invalid={Boolean(errors.kind)}>
          <FieldLabel>Record type</FieldLabel>
          <Select
            value={kind}
            items={RECORD_TYPES}
            onValueChange={(value) => {
              setKind(value)
              clearError("kind")
              setStatus("")
            }}
          >
            <SelectTrigger>
              <SelectValue placeholder="Choose a type" />
            </SelectTrigger>
            <SelectContent>
              {RECORD_TYPES.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {errors.kind && <FieldError match>{errors.kind}</FieldError>}
        </Field>

        <Field name="mood">
          <FieldLabel>Record mood</FieldLabel>
          <RadioGroup
            aria-label="Record mood"
            value={mood}
            onValueChange={setMood}
          >
            <Radio value="steady">Steady</Radio>
            <Radio value="lively">Lively</Radio>
            <Radio value="legendary">Legendary</Radio>
          </RadioGroup>
        </Field>
      </div>

      <Field name="note">
        <FieldLabel>Field note</FieldLabel>
        <Textarea
          value={note}
          placeholder="What is worth remembering?"
          onValueChange={(value) => setNote(value)}
        />
      </Field>

      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-muted/40 px-4 py-3">
        <Field name="shareNote" className="flex flex-row items-center gap-3">
          <Switch
            checked={shareNote}
            onCheckedChange={setShareNote}
          />
          <FieldLabel className="cursor-pointer">Share with Commons table</FieldLabel>
        </Field>

        <Field
          name="understood"
          invalid={Boolean(errors.understood)}
          className="flex flex-row items-center gap-2.5"
        >
          <Checkbox
            checked={understood}
            onCheckedChange={(checked) => {
              setUnderstood(Boolean(checked))
              clearError("understood")
              setStatus("")
            }}
          />
          <FieldLabel className="cursor-pointer">I understand this is demo data.</FieldLabel>
        </Field>
      </div>

      {errors.understood && (
        <p role="alert" className="text-sm font-medium text-destructive">
          {errors.understood}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit">
          <Mail aria-hidden="true" />
          Confirm locally
        </Button>
        <p role="status" className="text-sm font-medium text-muted-foreground">
          {status}
        </p>
      </div>
    </form>
  )
}
