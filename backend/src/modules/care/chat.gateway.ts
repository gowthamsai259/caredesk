import { Logger, UsePipes, ValidationPipe } from '@nestjs/common';
import {
  Ack,
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import type { Socket } from 'socket.io';
import { AuthService } from '../auth/auth.service';
import { ChatMessageDto } from './chat-message.dto';
import { ChatService } from './chat.service';

type ChatAck = { ok: true; data: Awaited<ReturnType<ChatService['saveAndReply']>> } | { ok: false; error: string };

@WebSocketGateway({
  cors: { origin: process.env.FRONTEND_ORIGIN ?? 'http://localhost:5173', credentials: true },
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(ChatGateway.name);

  constructor(private readonly auth: AuthService, private readonly chat: ChatService) {}

  async handleConnection(client: Socket) {
    const authStartedAt = Date.now();
    const token = client.handshake.auth?.token;
    this.logger.log(`Socket handshake reached gateway: id=${client.id}, origin=${client.handshake.headers.origin ?? 'unknown'}, transport=${client.conn.transport.name}, hasToken=${typeof token === 'string' && token.length > 0}`);
    if (typeof token !== 'string' || !token) {
      this.logger.warn('Rejected chat socket without an access token');
      client.disconnect(true);
      return;
    }
    // Socket.IO can deliver chat:send before this async connection hook has
    // finished verifying the token. Keep the verification promise on the
    // socket so the message handler can wait for it instead of mistaking
    // that race for an expired session.
    client.data.authenticatedUserId = this.auth.verifySession(token)
      .then((user) => {
        this.logger.log(`Authenticated chat socket: id=${client.id}, elapsedMs=${Date.now() - authStartedAt}`);
        return user.id;
      })
      .catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : 'unknown verification error';
        this.logger.warn(`Rejected chat socket: id=${client.id}, elapsedMs=${Date.now() - authStartedAt}, reason=${reason}`);
        return null;
      });
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Chat socket disconnected: id=${client.id}`);
  }

  @SubscribeMessage('chat:send')
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async handleMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: ChatMessageDto,
    @Ack() acknowledge: (response: ChatAck) => void,
  ) {
    const authResult = client.data.authenticatedUserId as Promise<string | null> | undefined;
    const userId = authResult ? await authResult : null;
    if (!userId) {
      acknowledge({ ok: false, error: 'Your session expired. Sign in again.' });
      client.disconnect(true);
      return;
    }
    try {
      const data = await this.chat.saveAndReply(userId, body);
      acknowledge({ ok: true, data });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Chat request failed.';
      this.logger.error(`Chat message failed: ${message}`);
      acknowledge({ ok: false, error: 'Could not save your message to the chat. Please try again.' });
    }
  }
}
