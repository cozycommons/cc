package keys

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"filippo.io/age"
)

var ageHeader = []byte("age-encryption.org/v1\n")

var (
	ErrNoIdentity     = errors.New("no identity on this machine")
	ErrNotRecipient   = errors.New("this identity is not a recipient")
	ErrIdentityExists = errors.New("identity already exists")
	ErrBadIdentity    = errors.New("identity file must hold exactly one AGE-SECRET-KEY line")
)

type Keyring struct {
	identity   *age.X25519Identity
	recipients []*age.X25519Recipient
}

func lines(path string) ([]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []string
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line != "" && !strings.HasPrefix(line, "#") {
			out = append(out, line)
		}
	}
	return out, scanner.Err()
}

func Load(identityPath, recipientsPath string) (*Keyring, error) {
	secret, err := lines(identityPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if len(secret) != 1 {
		return nil, ErrBadIdentity
	}
	identity, err := age.ParseX25519Identity(secret[0])
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrBadIdentity, err)
	}
	k := &Keyring{identity: identity, recipients: []*age.X25519Recipient{identity.Recipient()}}
	extra, err := lines(recipientsPath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	seen := map[string]bool{identity.Recipient().String(): true}
	for _, r := range extra {
		recipient, err := age.ParseX25519Recipient(r)
		if err != nil {
			return nil, fmt.Errorf("recipients file %s: %w", recipientsPath, err)
		}
		if !seen[recipient.String()] {
			seen[recipient.String()] = true
			k.recipients = append(k.recipients, recipient)
		}
	}
	return k, nil
}

func Init(identityPath string) (string, error) {
	identity, err := age.GenerateX25519Identity()
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(identityPath), 0o700); err != nil {
		return "", err
	}
	f, err := os.OpenFile(identityPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, os.ErrExist) {
		return "", ErrIdentityExists
	}
	if err != nil {
		return "", err
	}
	public := identity.Recipient().String()
	_, err = fmt.Fprintf(f, "# created: %s\n# public key: %s\n%s\n", time.Now().UTC().Format(time.RFC3339), public, identity)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	return public, err
}

func (k *Keyring) PublicKey() string {
	return k.identity.Recipient().String()
}

func (k *Keyring) Recipients() []string {
	out := make([]string, len(k.recipients))
	for i, r := range k.recipients {
		out[i] = r.String()
	}
	return out
}

func (k *Keyring) Seal(data []byte) ([]byte, error) {
	recipients := make([]age.Recipient, len(k.recipients))
	for i, r := range k.recipients {
		recipients[i] = r
	}
	var buf bytes.Buffer
	w, err := age.Encrypt(&buf, recipients...)
	if err != nil {
		return nil, err
	}
	if _, err := w.Write(data); err != nil {
		return nil, err
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func (k *Keyring) Open(data []byte) ([]byte, error) {
	r, err := age.Decrypt(bytes.NewReader(data), k.identity)
	if err != nil {
		var noMatch *age.NoIdentityMatchError
		if errors.As(err, &noMatch) {
			return nil, ErrNotRecipient
		}
		return nil, err
	}
	return io.ReadAll(r)
}

func IsSealed(data []byte) bool {
	return bytes.HasPrefix(data, ageHeader)
}

func OpenMaybe(data []byte, k *Keyring) ([]byte, error) {
	if !IsSealed(data) {
		return data, nil
	}
	if k == nil {
		return nil, ErrNoIdentity
	}
	return k.Open(data)
}

func (k *Keyring) SealTo(w io.Writer) (io.WriteCloser, error) {
	recipients := make([]age.Recipient, len(k.recipients))
	for i, r := range k.recipients {
		recipients[i] = r
	}
	return age.Encrypt(w, recipients...)
}

func OpenReaderMaybe(r io.Reader, k *Keyring) (io.Reader, error) {
	buffered := bufio.NewReaderSize(r, 1<<16)
	head, err := buffered.Peek(len(ageHeader))
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	if !bytes.Equal(head, ageHeader) {
		return buffered, nil
	}
	if k == nil {
		return nil, ErrNoIdentity
	}
	out, err := age.Decrypt(buffered, k.identity)
	var noMatch *age.NoIdentityMatchError
	if errors.As(err, &noMatch) {
		return nil, ErrNotRecipient
	}
	return out, err
}
