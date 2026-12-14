package com.hrms.tracking.config;

import com.hrms.tracking.security.AuthenticatedEmployee;
import com.hrms.tracking.security.JwtTokenProvider;
import com.hrms.tracking.service.TenantLookupService;
import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.http.server.ServletServerHttpRequest;
import org.springframework.messaging.Message;
import org.springframework.messaging.MessageChannel;
import org.springframework.messaging.simp.config.ChannelRegistration;
import org.springframework.messaging.simp.config.MessageBrokerRegistry;
import org.springframework.messaging.simp.stomp.StompCommand;
import org.springframework.messaging.simp.stomp.StompHeaderAccessor;
import org.springframework.messaging.support.ChannelInterceptor;
import org.springframework.messaging.support.MessageHeaderAccessor;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.util.StringUtils;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.config.annotation.EnableWebSocketMessageBroker;
import org.springframework.web.socket.config.annotation.StompEndpointRegistry;
import org.springframework.web.socket.config.annotation.WebSocketMessageBrokerConfigurer;
import org.springframework.web.socket.server.HandshakeInterceptor;

import java.security.Principal;
import java.util.Arrays;
import java.util.Map;

@Configuration
@EnableWebSocketMessageBroker
@RequiredArgsConstructor
@Slf4j
public class WebSocketConfig implements WebSocketMessageBrokerConfigurer {

    private static final String WS_EMPLOYEE_ATTR = "wsAuthenticatedEmployee";

    private final JwtTokenProvider jwtTokenProvider;
    private final TenantLookupService tenantLookupService;

    @Value("${cors.allowed-origins:http://localhost:3000,http://localhost:4000,http://10.0.2.2:4000,http://10.0.2.2:8080,http://localhost:8080}")
    private String allowedOrigins;

    @Override
    public void configureMessageBroker(MessageBrokerRegistry config) {
        // broker destination prefix /topic
        config.enableSimpleBroker("/topic");
        // inbound destination prefix /app
        config.setApplicationDestinationPrefixes("/app");
    }

    @Override
    public void registerStompEndpoints(StompEndpointRegistry registry) {
        String[] origins = Arrays.stream(allowedOrigins.split(","))
                .map(String::trim)
                .filter(s -> !s.isEmpty())
                .toArray(String[]::new);

        HandshakeInterceptor jwtCookieHandshake = new HandshakeInterceptor() {
            @Override
            public boolean beforeHandshake(
                    ServerHttpRequest request,
                    ServerHttpResponse response,
                    WebSocketHandler wsHandler,
                    Map<String, Object> attributes) {
                if (request instanceof ServletServerHttpRequest servletReq) {
                    HttpServletRequest httpReq = servletReq.getServletRequest();
                    String jwt = extractJwtFromHttp(httpReq);
                    if (StringUtils.hasText(jwt) && jwtTokenProvider.validateToken(jwt)) {
                        attributes.put(WS_EMPLOYEE_ATTR, jwtTokenProvider.extractEmployee(jwt));
                    }
                }
                return true;
            }

            @Override
            public void afterHandshake(
                    ServerHttpRequest request,
                    ServerHttpResponse response,
                    WebSocketHandler wsHandler,
                    Exception exception) {
            }
        };

        // Native WebSocket STOMP endpoint
        registry.addEndpoint("/ws-tracking")
                .addInterceptors(jwtCookieHandshake)
                .setAllowedOriginPatterns(origins);

        // SockJS fallback STOMP endpoint
        registry.addEndpoint("/ws-tracking")
                .addInterceptors(jwtCookieHandshake)
                .setAllowedOriginPatterns(origins)
                .withSockJS();
    }

    @Override
    public void configureClientInboundChannel(ChannelRegistration registration) {
        registration.interceptors(new ChannelInterceptor() {
            @Override
            public Message<?> preSend(Message<?> message, MessageChannel channel) {
                StompHeaderAccessor accessor =
                        MessageHeaderAccessor.getAccessor(message, StompHeaderAccessor.class);
                if (accessor == null) return message;

                StompCommand cmd = accessor.getCommand();
                if (cmd == null) return message;

                if (StompCommand.CONNECT.equals(cmd)) {
                    AuthenticatedEmployee employee = resolveFromConnect(accessor);
                    if (employee == null) {
                        log.warn("Rejected unauthenticated STOMP CONNECT");
                        throw new AccessDeniedException("Authentication required for WebSocket tracking");
                    }
                    accessor.setUser(new UsernamePasswordAuthenticationToken(
                            employee, null, employee.getAuthorities()));
                    return message;
                }

                if (StompCommand.SEND.equals(cmd)) {
                    AuthenticatedEmployee employee = extractEmployee(accessor.getUser());
                    if (employee == null) {
                        throw new AccessDeniedException("Unauthenticated STOMP SEND rejected");
                    }
                    String dest = accessor.getDestination();
                    if (dest != null && dest.startsWith("/app/track/")) {
                        String pathUserId = dest.substring("/app/track/".length()).trim();
                        if (!employee.getUserId().equals(pathUserId)) {
                            log.warn("Rejected cross-user STOMP telemetry SEND: principal={} target={}",
                                    employee.getUserId(), pathUserId);
                            throw new AccessDeniedException("Cannot publish telemetry for another user");
                        }
                    }
                    return message;
                }

                if (StompCommand.SUBSCRIBE.equals(cmd)) {
                    AuthenticatedEmployee employee = extractEmployee(accessor.getUser());
                    if (employee == null) {
                        throw new AccessDeniedException("Unauthenticated STOMP SUBSCRIBE rejected");
                    }
                    authorizeSubscribe(employee, accessor.getDestination());
                }

                return message;
            }
        });
    }

    private void authorizeSubscribe(AuthenticatedEmployee employee, String destination) {
        if (destination == null) {
            throw new AccessDeniedException("Missing subscription destination");
        }
        if ("/topic/employees/live".equals(destination)) {
            if (!employee.isTrueSuperAdmin()) {
                throw new AccessDeniedException("Global live stream requires SUPER_ADMIN");
            }
            return;
        }
        if (destination.startsWith("/topic/company/")) {
            String rest = destination.substring("/topic/company/".length());
            String targetCompanyId = rest.split("/")[0];
            if (!employee.isHrRole() || (!employee.isTrueSuperAdmin()
                    && (employee.getCompanyId() == null || !employee.getCompanyId().equals(targetCompanyId)))) {
                throw new AccessDeniedException("Cross-company subscription denied");
            }
            return;
        }
        if (destination.startsWith("/topic/employee/")) {
            String targetId = destination.substring("/topic/employee/".length()).trim();
            if (targetId.isEmpty() || targetId.contains("/")) {
                throw new AccessDeniedException("Invalid employee topic destination");
            }
            if (employee.getUserId().equals(targetId)
                    || (employee.getEmployeeId() != null && employee.getEmployeeId().equals(targetId))) {
                return;
            }
            if (!employee.isHrRole()) {
                throw new AccessDeniedException("Cannot subscribe to another employee's location");
            }
            if (!employee.isTrueSuperAdmin()) {
                String targetCompany = tenantLookupService.resolveCompanyId(targetId);
                if (employee.getCompanyId() == null || targetCompany == null
                        || !employee.getCompanyId().equals(targetCompany)) {
                    throw new AccessDeniedException("Cross-company employee subscription denied");
                }
            }
        }
    }

    private AuthenticatedEmployee resolveFromConnect(StompHeaderAccessor accessor) {
        String rawAuth = accessor.getFirstNativeHeader("Authorization");
        if (!StringUtils.hasText(rawAuth)) {
            rawAuth = accessor.getFirstNativeHeader("authorization");
        }
        String token = null;
        if (StringUtils.hasText(rawAuth) && rawAuth.startsWith("Bearer ")) {
            token = rawAuth.substring(7).trim();
        } else {
            String tokenHeader = accessor.getFirstNativeHeader("token");
            if (StringUtils.hasText(tokenHeader)) {
                token = tokenHeader.trim();
            }
        }
        if (StringUtils.hasText(token) && jwtTokenProvider.validateToken(token)) {
            return jwtTokenProvider.extractEmployee(token);
        }
        Map<String, Object> attrs = accessor.getSessionAttributes();
        if (attrs != null && attrs.get(WS_EMPLOYEE_ATTR) instanceof AuthenticatedEmployee emp) {
            return emp;
        }
        return null;
    }

    private AuthenticatedEmployee extractEmployee(Principal principal) {
        if (principal instanceof UsernamePasswordAuthenticationToken auth
                && auth.getPrincipal() instanceof AuthenticatedEmployee emp) {
            return emp;
        }
        return null;
    }

    private String extractJwtFromHttp(HttpServletRequest request) {
        String headerAuth = request.getHeader("Authorization");
        if (StringUtils.hasText(headerAuth) && headerAuth.startsWith("Bearer ")) {
            return headerAuth.substring(7).trim();
        }
        if (request.getCookies() != null) {
            for (Cookie cookie : request.getCookies()) {
                if ("hrms_access_token".equals(cookie.getName()) && StringUtils.hasText(cookie.getValue())) {
                    return cookie.getValue().trim();
                }
            }
        }
        return null;
    }
}
