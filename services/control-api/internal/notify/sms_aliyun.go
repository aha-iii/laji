package notify

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/aliyun/alibaba-cloud-sdk-go/services/dysmsapi"
	"github.com/laji/agent-control/internal/config"
)

// AliyunSMS sends OTP codes via Aliyun dysmsapi.
type AliyunSMS struct {
	client       *dysmsapi.Client
	signName     string
	templateCode string
}

// NewAliyunSMS builds an Aliyun SMS provider from config.
func NewAliyunSMS(cfg config.Config) (*AliyunSMS, error) {
	if cfg.AliyunSMSAccessKey == "" || cfg.AliyunSMSSecret == "" {
		return nil, fmt.Errorf("ALIYUN_SMS_ACCESS_KEY and ALIYUN_SMS_SECRET are required for aliyun driver")
	}
	if cfg.AliyunSMSSignName == "" || cfg.AliyunSMSTemplateRegister == "" {
		return nil, fmt.Errorf("ALIYUN_SMS_SIGN_NAME and ALIYUN_SMS_TEMPLATE_REGISTER are required for aliyun driver")
	}

	client, err := dysmsapi.NewClientWithAccessKey("cn-hangzhou", cfg.AliyunSMSAccessKey, cfg.AliyunSMSSecret)
	if err != nil {
		return nil, fmt.Errorf("create dysmsapi client: %w", err)
	}

	return &AliyunSMS{
		client:       client,
		signName:     cfg.AliyunSMSSignName,
		templateCode: cfg.AliyunSMSTemplateRegister,
	}, nil
}

// SendOTP sends the OTP using the configured Aliyun template.
func (a *AliyunSMS) SendOTP(ctx context.Context, phoneE164, code string) error {
	_ = ctx

	param, err := json.Marshal(map[string]string{"code": code})
	if err != nil {
		return fmt.Errorf("marshal template param: %w", err)
	}

	req := dysmsapi.CreateSendSmsRequest()
	req.Scheme = "https"
	req.PhoneNumbers = phoneE164
	req.SignName = a.signName
	req.TemplateCode = a.templateCode
	req.TemplateParam = string(param)

	resp, err := a.client.SendSms(req)
	if err != nil {
		return fmt.Errorf("aliyun send sms: %w", err)
	}
	if resp.Code != "OK" {
		return fmt.Errorf("aliyun send sms: code=%s message=%s", resp.Code, resp.Message)
	}
	return nil
}
