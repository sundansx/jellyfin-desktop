#ifndef INPUTREMOTEAPI_H
#define INPUTREMOTEAPI_H

#include <QByteArray>
#include <QHash>
#include <QString>
#include <QTcpServer>
#include <QTcpSocket>
#include <QUdpSocket>

#include "InputComponent.h"

// Non-keyboard remote control API.
//
// Listens on a (by default loopback-only) TCP port and the same UDP port and
// accepts three framings, auto-detected per connection:
//
//   1. Plain text lines:   "play\n", "seek +10\n", "volume 40\n"   -> "OK\n" / "ERR <why>\n"
//   2. JSON lines:         {"cmd":"seek","arg":"+10"}\n           -> {"ok":true,...}\n
//   3. HTTP:               GET /api/seek/+10   or  /api/seek?arg=%2B10
//
// Run "help" (or GET /) for the command list, "status" for player state.
// See docs/remote-api.md.
class InputRemoteApi : public InputBase
{
  Q_OBJECT
public:
  explicit InputRemoteApi(QObject* parent = nullptr);

  bool initInput() override;
  const char* inputName() override { return "remoteapi"; }

  // Pure parsing/dispatch entry point (also used by the tests).
  // Returns true on success; `reply` receives the plain-text reply body.
  // `authed` is in/out: per-connection authentication state.
  bool execute(const QString& line, bool& authed, QString& reply);

  enum ArgMode { NoArg, OptionalArg, RequiredArg };
  struct CommandDef
  {
    const char* name;
    const char* action;   // "api:<op> [fixed]" -> web client, "host:<cmd>" -> host, "" -> special
    ArgMode arg;
    const char* help;
  };
  static const CommandDef* findCommand(const QString& name);
  static QString helpText();

private Q_SLOTS:
  void newConnection();
  void socketReadyRead();
  void datagramReady();

private:
  bool runCommand(const QString& name, const QString& arg, QString& reply);
  QString handleJson(const QByteArray& line, bool& authed);
  QByteArray handleHttp(const QByteArray& request, bool& authed);

  QTcpServer* m_tcp = nullptr;
  QUdpSocket* m_udp = nullptr;
  QString m_token;
  QHash<QTcpSocket*, bool> m_authed;
};

#endif // INPUTREMOTEAPI_H
