package com.hrms.tracking.controller;

import com.hrms.tracking.dto.LiveTelemetryPacket;
import com.hrms.tracking.entity.TimelineStop;
import com.hrms.tracking.repository.TimelineStopRepository;
import com.hrms.tracking.security.AuthenticatedEmployee;
import com.hrms.tracking.service.AsyncTrackingBatchService;
import com.hrms.tracking.service.ReverseGeocodingService;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.messaging.handler.annotation.DestinationVariable;
import org.springframework.messaging.handler.annotation.MessageMapping;
import org.springframework.messaging.handler.annotation.Payload;
import org.springframework.messaging.simp.SimpMessagingTemplate;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.stereotype.Controller;

import java.security.Principal;
import java.time.Instant;
import java.time.LocalDateTime;
import java.util.UUID;

@Controller
@RequiredArgsConstructor
@Slf4j
public class TrackingWebSocketController {

    private final SimpMessagingTemplate messagingTemplate;
    private final AsyncTrackingBatchService batchService;
    private final ReverseGeocodingService geocodingService;
    private final TimelineStopRepository timelineStopRepository;

    /**
     * Mobile client streams live telemetry coordinates via STOMP to /app/track/{userId}
     * Authenticated principal is bound to userId and companyId before broadcasting.
     */
    @MessageMapping("/track/{userId}")
    public void handleLiveTrack(
            @DestinationVariable("userId") String userId,
            @Payload LiveTelemetryPacket packet,
            Principal principal) {

        if (packet == null) return;

        AuthenticatedEmployee authEmployee = extractPrincipal(principal);
        if (authEmployee == null || !authEmployee.getUserId().equals(userId)) {
            log.warn("Rejected unauthenticated or forged telemetry for userId={}", userId);
            throw new AccessDeniedException("Cannot publish telemetry for another user");
        }

        packet.setUserId(authEmployee.getUserId());
        packet.setCompanyId(authEmployee.getCompanyId());
        if (packet.getEmployeeCode() == null && authEmployee.getEmployeeCode() != null) {
            packet.setEmployeeCode(authEmployee.getEmployeeCode());
        }

        if (packet.getTimestamp() == null || packet.getTimestamp().isEmpty()) {
            packet.setTimestamp(Instant.now().toString());
        }

        // 1. Immediately broadcast transient telemetry to tenant-scoped HR dashboard channels
        messagingTemplate.convertAndSend("/topic/employee/" + authEmployee.getUserId(), packet);
        if (authEmployee.getEmployeeId() != null
                && !authEmployee.getEmployeeId().equals(authEmployee.getUserId())) {
            messagingTemplate.convertAndSend("/topic/employee/" + authEmployee.getEmployeeId(), packet);
        }
        if (authEmployee.getCompanyId() != null) {
            messagingTemplate.convertAndSend(
                    "/topic/company/" + authEmployee.getCompanyId() + "/employees/live",
                    packet
            );
        }

        // 2. Hand off to decoupled async batch buffer for periodic persistence
        batchService.enqueue(packet);

        // 3. If stop / stationary state event detected, record TimelineStop with reverse geocoded landmark
        if (Boolean.TRUE.equals(packet.getIsStationary()) && packet.getLatitude() != null && packet.getLongitude() != null) {
            handleStationaryStopEvent(authEmployee.getUserId(), packet);
        }
    }

    private AuthenticatedEmployee extractPrincipal(Principal principal) {
        if (principal instanceof UsernamePasswordAuthenticationToken auth
                && auth.getPrincipal() instanceof AuthenticatedEmployee emp) {
            return emp;
        }
        return null;
    }

    private void handleStationaryStopEvent(String userId, LiveTelemetryPacket packet) {
        try {
            ReverseGeocodingService.GeocodedAddress address =
                    geocodingService.resolveAddress(packet.getLatitude(), packet.getLongitude());

            String sessionId = packet.getSessionId() != null ? packet.getSessionId() : "session_auto_" + userId;
            LocalDateTime now = LocalDateTime.now();

            TimelineStop stop = TimelineStop.builder()
                    .id(UUID.randomUUID().toString())
                    .sessionId(sessionId)
                    .userId(userId)
                    .arrivalTime(now)
                    .departureTime(null)
                    .latitude(packet.getLatitude())
                    .longitude(packet.getLongitude())
                    .placeName(address.getPlaceName())
                    .streetAddress(address.getStreetAddress())
                    .stayDurationMinutes(0L)
                    .build();

            timelineStopRepository.save(stop);
            log.info("Stationary Stop recorded for user {}: {}", userId, address.getPlaceName());
        } catch (Exception e) {
            log.warn("Failed to persist stationary stop: {}", e.getMessage());
        }
    }
}
