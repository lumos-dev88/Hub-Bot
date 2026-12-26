package domain

import (
	"fmt"
	"net/http"
)

// ErrorCode represents standardized API error codes matching Hub-Bot conventions.
type ErrorCode string

const (
	ErrValidation    ErrorCode = "VALIDATION_ERROR"
	ErrUnauthorized  ErrorCode = "UNAUTHORIZED"
	ErrForbidden     ErrorCode = "FORBIDDEN"
	ErrNotFound      ErrorCode = "NOT_FOUND"
	ErrRouteNotFound ErrorCode = "ROUTE_NOT_FOUND"
	ErrConflict      ErrorCode = "CONFLICT"
	ErrBotStart      ErrorCode = "BOT_START_FAILED"
	ErrInternal      ErrorCode = "INTERNAL_ERROR"
)

// AppError is a typed domain/service error mapped deterministically to HTTP ApiEnvelope responses.
type AppError struct {
	Status  int            `json:"-"`
	Code    ErrorCode      `json:"code"`
	Message string         `json:"message"`
	Details map[string]any `json:"details,omitempty"`
	Cause   error          `json:"-"`
}

func (e *AppError) Error() string {
	if e.Cause != nil {
		return fmt.Sprintf("%s: %s (%v)", e.Code, e.Message, e.Cause)
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

func (e *AppError) Unwrap() error {
	return e.Cause
}

func ValidationError(msg string, details map[string]any) *AppError {
	return &AppError{
		Status:  http.StatusBadRequest,
		Code:    ErrValidation,
		Message: msg,
		Details: details,
	}
}

func UnauthorizedError(msg string) *AppError {
	return &AppError{
		Status:  http.StatusUnauthorized,
		Code:    ErrUnauthorized,
		Message: msg,
	}
}

func ForbiddenError(msg string) *AppError {
	return &AppError{
		Status:  http.StatusForbidden,
		Code:    ErrForbidden,
		Message: msg,
	}
}

func ForbiddenErrorWithDetails(msg string, details map[string]any) *AppError {
	return &AppError{
		Status:  http.StatusForbidden,
		Code:    ErrForbidden,
		Message: msg,
		Details: details,
	}
}

func NotFoundError(msg string) *AppError {
	return &AppError{
		Status:  http.StatusNotFound,
		Code:    ErrNotFound,
		Message: msg,
	}
}

func RouteNotFoundError(path string) *AppError {
	return &AppError{
		Status:  http.StatusNotFound,
		Code:    ErrRouteNotFound,
		Message: fmt.Sprintf("route not found: %s", path),
	}
}

func ConflictError(msg string) *AppError {
	return &AppError{
		Status:  http.StatusConflict,
		Code:    ErrConflict,
		Message: msg,
	}
}

func BotStartError(msg string, cause error) *AppError {
	return &AppError{
		Status:  http.StatusBadGateway,
		Code:    ErrBotStart,
		Message: msg,
		Cause:   cause,
	}
}

func InternalError(msg string, cause error) *AppError {
	return &AppError{
		Status:  http.StatusInternalServerError,
		Code:    ErrInternal,
		Message: msg,
		Cause:   cause,
	}
}
