#include "InputRemoteApi.h"

#include <QCoreApplication>
#include <QDebug>
#include <QHostAddress>
#include <QJsonDocument>
#include <QJsonObject>
#include <QRegularExpression>
#include <QTimer>
#include <QUrl>
#include <QUrlQuery>

#include "settings/SettingsComponent.h"
#include "system/SystemComponent.h"

#define REMOTE_API_SOURCE "direct"   // bypasses the keymaps: keycode == action
#define MAX_BUFFER 65536

///////////////////////////////////////////////////////////////////////////////////////////////////
// Command table.
//
// action:  "api:<op>[ fixedarg]"  handled by native/inputPlugin.js in the web client
//          "host:<cmd>"           handled here, in the host (see registerHostCommand users)
//          ""                     handled specially in runCommand()
//
// Several names point at the same operation so that a remote can bind the obvious word,
// e.g. "ccoff" == "subtitles off".
///////////////////////////////////////////////////////////////////////////////////////////////////
static const InputRemoteApi::CommandDef kCommands[] = {
  // --- navigation -------------------------------------------------------------------------------
  { "up",            "api:up",            InputRemoteApi::NoArg, "Navigate up" },
  { "down",          "api:down",          InputRemoteApi::NoArg, "Navigate down" },
  { "left",          "api:left",          InputRemoteApi::NoArg, "Navigate left" },
  { "right",         "api:right",         InputRemoteApi::NoArg, "Navigate right" },
  { "select",        "api:select",        InputRemoteApi::NoArg, "OK / activate focused item" },
  { "ok",            "api:select",        InputRemoteApi::NoArg, "Alias of select" },
  { "enter",         "api:select",        InputRemoteApi::NoArg, "Alias of select" },
  { "back",          "api:back",          InputRemoteApi::NoArg, "Go back" },
  { "home",          "api:home",          InputRemoteApi::NoArg, "Go to the home screen" },
  { "menu",          "api:menu",          InputRemoteApi::NoArg, "Context menu for the focused item" },
  { "info",          "api:info",          InputRemoteApi::NoArg, "Show item details / OSD" },
  { "pageup",        "api:pageup",        InputRemoteApi::NoArg, "Page up" },
  { "pagedown",      "api:pagedown",      InputRemoteApi::NoArg, "Page down" },
  { "search",        "api:search",        InputRemoteApi::NoArg, "Open search" },
  { "settings",      "api:settings",      InputRemoteApi::NoArg, "Open settings" },
  { "guide",         "api:guide",         InputRemoteApi::NoArg, "Open the Live TV guide" },
  { "livetv",        "api:livetv",        InputRemoteApi::NoArg, "Open Live TV" },
  { "nowplaying",    "api:nowplaying",    InputRemoteApi::NoArg, "Open the now-playing screen" },

  // --- transport --------------------------------------------------------------------------------
  { "play",          "api:play",          InputRemoteApi::NoArg, "Resume playback" },
  { "pause",         "api:pause",         InputRemoteApi::NoArg, "Pause playback" },
  { "playpause",     "api:playpause",     InputRemoteApi::NoArg, "Toggle play/pause" },
  { "stop",          "api:stop",          InputRemoteApi::NoArg, "Stop playback" },
  { "next",          "api:next",          InputRemoteApi::NoArg, "Next item in the queue" },
  { "previous",      "api:previous",      InputRemoteApi::NoArg, "Previous item in the queue" },
  { "prev",          "api:previous",      InputRemoteApi::NoArg, "Alias of previous" },
  { "fastforward",   "api:fastforward",   InputRemoteApi::NoArg, "Skip forward (client default step)" },
  { "ff",            "api:fastforward",   InputRemoteApi::NoArg, "Alias of fastforward" },
  { "rewind",        "api:rewind",        InputRemoteApi::NoArg, "Skip back (client default step)" },
  { "rew",           "api:rewind",        InputRemoteApi::NoArg, "Alias of rewind" },
  { "skipforward",   "api:seek +30",      InputRemoteApi::NoArg, "Seek +30 seconds" },
  { "skipback",      "api:seek -10",      InputRemoteApi::NoArg, "Seek -10 seconds" },
  { "seek",          "api:seek",          InputRemoteApi::RequiredArg, "Seek: +N / -N seconds, N absolute seconds, N% of duration, or h:mm:ss" },
  { "nextchapter",   "api:nextchapter",   InputRemoteApi::NoArg, "Next chapter" },
  { "prevchapter",   "api:prevchapter",   InputRemoteApi::NoArg, "Previous chapter" },
  { "restart",       "api:seek 0",        InputRemoteApi::NoArg, "Jump to the start of the current item" },

  // --- volume -----------------------------------------------------------------------------------
  { "volumeup",      "api:volumeup",      InputRemoteApi::NoArg, "Volume up" },
  { "volumedown",    "api:volumedown",    InputRemoteApi::NoArg, "Volume down" },
  { "volume",        "api:volume",        InputRemoteApi::RequiredArg, "Set volume 0-100, or +N / -N relative" },
  { "mute",          "api:mute",          InputRemoteApi::NoArg, "Mute" },
  { "unmute",        "api:unmute",        InputRemoteApi::NoArg, "Unmute" },
  { "togglemute",    "api:togglemute",    InputRemoteApi::NoArg, "Toggle mute" },

  // --- audio / subtitles ------------------------------------------------------------------------
  { "audio",         "api:audio",         InputRemoteApi::OptionalArg, "Audio track: next (default), prev, or stream index" },
  { "audionext",     "api:audio next",    InputRemoteApi::NoArg, "Next audio track" },
  { "audioprev",     "api:audio prev",    InputRemoteApi::NoArg, "Previous audio track" },
  { "subtitles",     "api:subtitles",     InputRemoteApi::OptionalArg, "Subtitles: next (default), prev, on, off, toggle, or stream index" },
  { "cc",            "api:subtitles toggle", InputRemoteApi::NoArg, "Toggle closed captions / subtitles" },
  { "ccon",          "api:subtitles on",  InputRemoteApi::NoArg, "Subtitles on (last used, else default, else first)" },
  { "ccoff",         "api:subtitles off", InputRemoteApi::NoArg, "Subtitles off" },
  { "cctoggle",      "api:subtitles toggle", InputRemoteApi::NoArg, "Toggle subtitles" },
  { "ccnext",        "api:subtitles next", InputRemoteApi::NoArg, "Next subtitle track (cycles through off)" },
  { "ccprev",        "api:subtitles prev", InputRemoteApi::NoArg, "Previous subtitle track (cycles through off)" },

  // --- playback modes ---------------------------------------------------------------------------
  { "speed",         "api:speed",         InputRemoteApi::RequiredArg, "Playback speed: up, down, reset, or a multiplier like 1.5" },
  { "shuffle",       "api:shuffle",       InputRemoteApi::OptionalArg, "Queue shuffle: on, off, toggle (default)" },
  { "repeat",        "api:repeat",        InputRemoteApi::OptionalArg, "Repeat: none, all, one, cycle (default)" },

  // --- window / host ----------------------------------------------------------------------------
  { "fullscreen",    "host:fullscreen",   InputRemoteApi::NoArg, "Toggle fullscreen" },
  { "aspect",        "host:cycle_setting video.aspect", InputRemoteApi::NoArg, "Cycle video aspect ratio" },
  { "mpv",           "host:player",       InputRemoteApi::RequiredArg, "Run a raw mpv command string, e.g. 'mpv cycle sub-visibility'" },
  { "raw",           "",                  InputRemoteApi::RequiredArg, "Inject any input action, e.g. 'raw cycle_audio' or 'raw host:fullscreen'" },
  { "quit",          "",                  InputRemoteApi::NoArg, "Quit the application" },

  // --- introspection ----------------------------------------------------------------------------
  { "status",        "",                  InputRemoteApi::NoArg, "Player state as JSON (position, volume, tracks, ...)" },
  { "ping",          "",                  InputRemoteApi::NoArg, "Replies 'pong'" },
  { "help",          "",                  InputRemoteApi::NoArg, "List commands" },
};

///////////////////////////////////////////////////////////////////////////////////////////////////
const InputRemoteApi::CommandDef* InputRemoteApi::findCommand(const QString& name)
{
  const QString n = name.toLower();
  for (const auto& c : kCommands)
    if (n == QLatin1String(c.name))
      return &c;
  if (n == QLatin1String("commands"))
    return findCommand("help");
  return nullptr;
}

///////////////////////////////////////////////////////////////////////////////////////////////////
QString InputRemoteApi::helpText()
{
  QString out;
  for (const auto& c : kCommands)
  {
    QString arg = c.arg == RequiredArg ? " <arg>" : (c.arg == OptionalArg ? " [arg]" : "");
    out += QString("%1%2\t%3\n").arg(QLatin1String(c.name), arg, QLatin1String(c.help));
  }
  return out;
}

///////////////////////////////////////////////////////////////////////////////////////////////////
InputRemoteApi::InputRemoteApi(QObject* parent) : InputBase(parent)
{
}

///////////////////////////////////////////////////////////////////////////////////////////////////
bool InputRemoteApi::initInput()
{
  auto& settings = SettingsComponent::Get();
  if (!settings.value(SETTINGS_SECTION_MAIN, "remoteApiEnabled").toBool())
  {
    qInfo() << "Remote control API disabled (main.remoteApiEnabled=false)";
    return false;
  }

  int port = settings.value(SETTINGS_SECTION_MAIN, "remoteApiPort").toInt();
  if (port <= 0 || port > 65535)
    port = 8765;

  QHostAddress bind(settings.value(SETTINGS_SECTION_MAIN, "remoteApiBind").toString());
  if (bind.isNull())
    bind = QHostAddress(QHostAddress::LocalHost);

  m_token = settings.value(SETTINGS_SECTION_MAIN, "remoteApiToken").toString();
  if (m_token.isEmpty() && !bind.isLoopback())
    qWarning() << "Remote control API is bound to a non-loopback address without remoteApiToken set;"
                  " anyone on the network can control the player.";

  m_tcp = new QTcpServer(this);
  connect(m_tcp, &QTcpServer::newConnection, this, &InputRemoteApi::newConnection);
  if (!m_tcp->listen(bind, static_cast<quint16>(port)))
  {
    qWarning() << "Remote control API: TCP listen failed on" << bind.toString() << port
               << m_tcp->errorString();
    return false;
  }

  m_udp = new QUdpSocket(this);
  if (m_udp->bind(bind, static_cast<quint16>(port), QAbstractSocket::ShareAddress))
    connect(m_udp, &QUdpSocket::readyRead, this, &InputRemoteApi::datagramReady);
  else
    qWarning() << "Remote control API: UDP bind failed:" << m_udp->errorString();

  qInfo() << "Remote control API listening on" << bind.toString() << "port" << port << "(tcp+udp)";
  return true;
}

///////////////////////////////////////////////////////////////////////////////////////////////////
bool InputRemoteApi::runCommand(const QString& nameIn, const QString& argIn, QString& reply)
{
  const QString name = nameIn.trimmed().toLower();
  const QString arg = argIn.trimmed();

  const CommandDef* def = findCommand(name);
  if (!def)
  {
    reply = "unknown command '" + name + "' (try: help)";
    return false;
  }
  if (def->arg == RequiredArg && arg.isEmpty())
  {
    reply = "command '" + name + "' needs an argument";
    return false;
  }

  const QString action = QString::fromLatin1(def->action);

  // ---- special commands ----
  if (action.isEmpty())
  {
    if (name == "help" || name == "commands") { reply = helpText(); return true; }
    if (name == "ping") { reply = "pong"; return true; }
    if (name == "status")
    {
      reply = InputComponent::Get().remoteState();
      if (reply.isEmpty())
        reply = "{\"webClientConnected\":false}";
      return true;
    }
    if (name == "quit")
    {
      QTimer::singleShot(0, qApp, &QCoreApplication::quit);
      reply = "OK";
      return true;
    }
    if (name == "raw")
    {
      if (arg.startsWith("host:"))
        InputComponent::Get().executeActions(QStringList{arg});
      else
        emit receivedInput(REMOTE_API_SOURCE, arg, KeyPressed);
      reply = "OK";
      return true;
    }
  }

  QString full = action;
  if (def->arg != NoArg && !arg.isEmpty())
    full += " " + arg;

  if (full.startsWith("host:"))
  {
    InputComponent::Get().executeActions(QStringList{full});
  }
  else
  {
    if (!SystemComponent::Get().isWebClientConnected())
    {
      reply = "web client not connected";
      return false;
    }
    emit receivedInput(REMOTE_API_SOURCE, full, KeyPressed);
  }

  reply = "OK";
  return true;
}

///////////////////////////////////////////////////////////////////////////////////////////////////
bool InputRemoteApi::execute(const QString& lineIn, bool& authed, QString& reply)
{
  QString line = lineIn.trimmed();
  reply.clear();
  if (line.isEmpty())
    return true;

  // "auth <token> [command...]"
  if (line.startsWith("auth ", Qt::CaseInsensitive) || line.compare("auth", Qt::CaseInsensitive) == 0)
  {
    QString rest = line.mid(4).trimmed();
    int sp = rest.indexOf(QRegularExpression("\\s"));
    QString tok = sp < 0 ? rest : rest.left(sp);
    if (!m_token.isEmpty() && tok != m_token)
    {
      reply = "bad token";
      return false;
    }
    authed = true;
    line = sp < 0 ? QString() : rest.mid(sp).trimmed();
    if (line.isEmpty())
    {
      reply = "OK";
      return true;
    }
  }

  if (!m_token.isEmpty() && !authed)
  {
    reply = "auth required (send: auth <token>)";
    return false;
  }

  int sp = line.indexOf(QRegularExpression("\\s"));
  QString name = sp < 0 ? line : line.left(sp);
  QString arg = sp < 0 ? QString() : line.mid(sp).trimmed();
  return runCommand(name, arg, reply);
}

///////////////////////////////////////////////////////////////////////////////////////////////////
QString InputRemoteApi::handleJson(const QByteArray& line, bool& authed)
{
  QJsonParseError err;
  QJsonDocument doc = QJsonDocument::fromJson(line, &err);
  QJsonObject out;
  if (!doc.isObject())
  {
    out["ok"] = false;
    out["error"] = "invalid JSON: " + err.errorString();
    return QString::fromUtf8(QJsonDocument(out).toJson(QJsonDocument::Compact));
  }

  QJsonObject in = doc.object();
  QString reply;
  bool ok = true;
  QString cmd = in.value("cmd").toString();
  if (cmd.isEmpty())
    cmd = in.value("command").toString();

  if (in.contains("token"))
  {
    QString tok = in.value("token").toString();
    if (m_token.isEmpty() || tok == m_token)
      authed = true;
  }
  if (!m_token.isEmpty() && !authed)
  {
    ok = false;
    reply = "auth required";
  }
  else
  {
    QJsonValue a = in.value("arg");
    QString arg = a.isString() ? a.toString() : (a.isDouble() ? QString::number(a.toDouble()) : QString());
    ok = runCommand(cmd, arg, reply);
  }

  out["ok"] = ok;
  if (ok && cmd.trimmed().toLower() == "status")
    out["state"] = QJsonDocument::fromJson(reply.toUtf8()).object();
  else
    out[ok ? "reply" : "error"] = reply;
  return QString::fromUtf8(QJsonDocument(out).toJson(QJsonDocument::Compact));
}

///////////////////////////////////////////////////////////////////////////////////////////////////
QByteArray InputRemoteApi::handleHttp(const QByteArray& request, bool& authed)
{
  auto respond = [](int code, const char* status, const QByteArray& body, const char* ctype) {
    QByteArray r = "HTTP/1.1 " + QByteArray::number(code) + " " + status + "\r\n";
    r += "Content-Type: " + QByteArray(ctype) + "\r\n";
    r += "Content-Length: " + QByteArray::number(body.size()) + "\r\n";
    r += "Connection: close\r\n\r\n";
    return r + body;
  };

  const int eol = request.indexOf("\r\n");
  const QList<QByteArray> parts = request.left(eol).split(' ');
  if (parts.size() < 2)
    return respond(400, "Bad Request", "bad request\n", "text/plain");

  QUrl url = QUrl::fromEncoded(parts[1]);
  QUrlQuery query(url);

  // token: ?token=..., "X-Token:" header, or "Authorization: Bearer ..."
  QString tok = query.queryItemValue("token");
  for (const QByteArray& h : request.left(request.indexOf("\r\n\r\n")).split('\n'))
  {
    const QByteArray hl = h.trimmed();
    if (hl.toLower().startsWith("x-token:"))
      tok = QString::fromUtf8(hl.mid(8).trimmed());
    else if (hl.toLower().startsWith("authorization:"))
    {
      QString v = QString::fromUtf8(hl.mid(14).trimmed());
      if (v.startsWith("Bearer ", Qt::CaseInsensitive))
        tok = v.mid(7).trimmed();
    }
  }
  if (!m_token.isEmpty() && tok == m_token)
    authed = true;
  if (!m_token.isEmpty() && !authed)
    return respond(401, "Unauthorized", "{\"ok\":false,\"error\":\"auth required\"}\n", "application/json");

  QStringList segs;
  for (const QString& s : url.path(QUrl::FullyEncoded).split('/', Qt::SkipEmptyParts))
    segs << QUrl::fromPercentEncoding(s.toUtf8());
  if (!segs.isEmpty() && segs.first().compare("api", Qt::CaseInsensitive) == 0)
    segs.removeFirst();

  if (segs.isEmpty())
    return respond(200, "OK", helpText().toUtf8(), "text/plain; charset=utf-8");

  const QString cmd = segs.takeFirst();
  QString arg = segs.join('/');
  if (arg.isEmpty())
    arg = query.queryItemValue("arg", QUrl::FullyDecoded);

  QString reply;
  const bool ok = runCommand(cmd, arg, reply);
  QJsonObject out;
  out["ok"] = ok;
  if (ok && cmd.toLower() == "status")
    out["state"] = QJsonDocument::fromJson(reply.toUtf8()).object();
  else
    out[ok ? "reply" : "error"] = reply;
  return respond(ok ? 200 : 400, ok ? "OK" : "Bad Request",
                 QJsonDocument(out).toJson(QJsonDocument::Compact) + "\n", "application/json");
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void InputRemoteApi::newConnection()
{
  while (QTcpSocket* s = m_tcp->nextPendingConnection())
  {
    m_authed.insert(s, false);
    connect(s, &QTcpSocket::readyRead, this, &InputRemoteApi::socketReadyRead);
    connect(s, &QTcpSocket::disconnected, this, [this, s]() {
      m_authed.remove(s);
      s->deleteLater();
    });
  }
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void InputRemoteApi::socketReadyRead()
{
  auto* s = qobject_cast<QTcpSocket*>(sender());
  if (!s)
    return;

  QByteArray buf = s->property("buf").toByteArray() + s->readAll();
  if (buf.size() > MAX_BUFFER)
  {
    s->disconnectFromHost();
    return;
  }

  bool authed = m_authed.value(s, false);

  // HTTP: wait for the end of the headers, answer once, close.
  if (buf.startsWith("GET ") || buf.startsWith("POST ") || buf.startsWith("HEAD "))
  {
    if (!buf.contains("\r\n\r\n"))
    {
      s->setProperty("buf", buf);
      return;
    }
    s->write(handleHttp(buf, authed));
    s->disconnectFromHost();
    return;
  }

  // Line protocol (plain or JSON), one reply per line.
  int nl;
  while ((nl = buf.indexOf('\n')) >= 0)
  {
    const QByteArray line = buf.left(nl).trimmed();
    buf.remove(0, nl + 1);
    if (line.isEmpty())
      continue;

    QByteArray out;
    if (line.startsWith('{'))
    {
      out = handleJson(line, authed).toUtf8();
    }
    else
    {
      QString reply;
      bool ok = execute(QString::fromUtf8(line), authed, reply);
      if (ok && reply == "OK")
        out = "OK";
      else if (ok)
        out = reply.toUtf8().trimmed();
      else
        out = "ERR " + reply.toUtf8();
    }
    s->write(out + "\n");
  }

  m_authed[s] = authed;
  s->setProperty("buf", buf);
}

///////////////////////////////////////////////////////////////////////////////////////////////////
void InputRemoteApi::datagramReady()
{
  while (m_udp->hasPendingDatagrams())
  {
    QByteArray data;
    data.resize(static_cast<int>(m_udp->pendingDatagramSize()));
    QHostAddress from;
    quint16 port = 0;
    m_udp->readDatagram(data.data(), data.size(), &from, &port);

    bool authed = false;   // UDP is stateless: send "auth <token> <command>" when a token is set
    QByteArray out;
    for (const QByteArray& line : data.split('\n'))
    {
      if (line.trimmed().isEmpty())
        continue;
      if (line.trimmed().startsWith('{'))
      {
        out += handleJson(line.trimmed(), authed).toUtf8() + "\n";
        continue;
      }
      QString reply;
      bool ok = execute(QString::fromUtf8(line), authed, reply);
      out += (ok ? reply.toUtf8().trimmed() : "ERR " + reply.toUtf8()) + "\n";
    }
    if (!out.isEmpty())
      m_udp->writeDatagram(out, from, port);
  }
}
