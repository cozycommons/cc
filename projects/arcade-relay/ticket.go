package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	TicketPrefix        = "wt2."
	TicketKeyDomain     = "cozy-arcade-wt-relay-v2"
	MaxTicketFutureTTL  = 5 * time.Minute
	MaxTicketLength     = 700
	MaxNameBytes        = 64
	ProfilePeer16       = "peer16"
	ProfileIPv412       = "ipv4_12"
	IPv4SubnetPrefixU32 = uint32(10<<24 | 36<<16 | 0<<8)
	IPv4SubnetBroadcast = uint32(10<<24 | 36<<16 | 0<<8 | 255)
	IPv4GlobalBroadcast = uint32(0xffffffff)
)

var (
	roomCodeRE = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{3,31}$`)
	ticketRE   = regexp.MustCompile(`^wt2\.[A-Za-z0-9_-]{16,620}\.[A-Za-z0-9_-]{22}$`)

	ErrInvalidTicket = errors.New("invalid relay ticket")
)

type TicketClaims struct {
	Room          string `json:"r"`
	UserID        string `json:"u"`
	IssuedAt      int64  `json:"i"`
	ExpiresAt     int64  `json:"e"`
	Profile       string `json:"p"`
	SeatID        uint16 `json:"id"`
	Host          bool   `json:"h"`
	Name          string `json:"n"`
	MaxPlayers    int    `json:"m"`
	MembershipSeq uint64 `json:"s,omitempty"`
}

func (c TicketClaims) IPv4() uint32 {
	return IPv4SubnetPrefixU32 | uint32(c.SeatID&0xff)
}

func (c TicketClaims) IPv4Text() string {
	return fmt.Sprintf("10.36.0.%d", c.SeatID&0xff)
}

func (c TicketClaims) IPv4Bytes() [4]byte {
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], c.IPv4())
	return b
}

type TicketVerifier struct {
	key []byte
	now func() time.Time
}

func NewTicketVerifier(secret string) (*TicketVerifier, error) {
	if len(strings.TrimSpace(secret)) < 16 {
		return nil, errors.New("ARCADE_RELAY_TICKET_SECRET must be at least 16 characters")
	}
	sum := sha256.Sum256([]byte(TicketKeyDomain + ":" + secret))
	return &TicketVerifier{
		key: sum[:],
		now: time.Now,
	}, nil
}

func (v *TicketVerifier) sign(payload string) string {
	mac := hmac.New(sha256.New, v.key)
	mac.Write([]byte(payload))
	digest := mac.Sum(nil)[:16]
	return base64.RawURLEncoding.EncodeToString(digest)
}

func (v *TicketVerifier) Issue(claims TicketClaims) (string, error) {
	now := v.now()
	if claims.IssuedAt == 0 {
		claims.IssuedAt = now.Unix()
	}
	if err := validateClaims(claims, now); err != nil {
		return "", err
	}
	raw, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	payload := base64.RawURLEncoding.EncodeToString(raw)
	return TicketPrefix + payload + "." + v.sign(payload), nil
}

func (v *TicketVerifier) Verify(ticket, expectedProfile, expectedRoom string) (TicketClaims, error) {
	if len(ticket) == 0 || len(ticket) > MaxTicketLength || !ticketRE.MatchString(ticket) {
		return TicketClaims{}, ErrInvalidTicket
	}
	body := strings.TrimPrefix(ticket, TicketPrefix)
	payload, sig, ok := strings.Cut(body, ".")
	if !ok {
		return TicketClaims{}, ErrInvalidTicket
	}
	expectedSig := v.sign(payload)
	if !hmac.Equal([]byte(sig), []byte(expectedSig)) {
		return TicketClaims{}, ErrInvalidTicket
	}
	raw, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil {
		return TicketClaims{}, ErrInvalidTicket
	}
	var claims TicketClaims
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&claims); err != nil {
		return TicketClaims{}, ErrInvalidTicket
	}
	if err := validateClaims(claims, v.now()); err != nil {
		return TicketClaims{}, ErrInvalidTicket
	}
	if claims.Profile != expectedProfile || claims.Room != expectedRoom {
		return TicketClaims{}, ErrInvalidTicket
	}
	return claims, nil
}

func validateClaims(c TicketClaims, now time.Time) error {
	if !roomCodeRE.MatchString(c.Room) {
		return ErrInvalidTicket
	}
	if c.UserID == "" || len(c.UserID) > 64 {
		return ErrInvalidTicket
	}
	if len(c.Name) > MaxNameBytes || !utf8.ValidString(c.Name) {
		return ErrInvalidTicket
	}
	nowUnix := now.Unix()
	if c.IssuedAt <= 0 || c.IssuedAt > nowUnix+60 {
		return ErrInvalidTicket
	}
	if c.ExpiresAt < nowUnix || c.ExpiresAt > nowUnix+int64(MaxTicketFutureTTL.Seconds()) || c.ExpiresAt < c.IssuedAt {
		return ErrInvalidTicket
	}
	if c.MaxPlayers < 1 || c.MaxPlayers > MaxPeersPerRoom {
		return ErrInvalidTicket
	}
	switch c.Profile {
	case ProfilePeer16:
		if c.Host && c.SeatID != 0 {
			return ErrInvalidTicket
		}
		if !c.Host && c.SeatID == 0 {
			return ErrInvalidTicket
		}
	case ProfileIPv412:
		if c.SeatID < 1 || c.SeatID > 254 {
			return ErrInvalidTicket
		}
	default:
		return ErrInvalidTicket
	}
	return nil
}

func validProfile(profile string) bool {
	return profile == ProfilePeer16 || profile == ProfileIPv412
}

func isBroadcastIP(ip uint32) bool {
	return ip == IPv4GlobalBroadcast || ip == IPv4SubnetBroadcast
}
