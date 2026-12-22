#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <EventKit/EventKit.h>
#include <math.h>
#include <stdint.h>
#include <string.h>
#include <stdatomic.h>

typedef void (*xtwork_eventkit_change_cb)(void);

static EKEventStore *g_store = nil;
static id g_changeObserver = nil;
static _Atomic(uintptr_t) g_changeCallback = 0;
static NSMutableDictionary<NSNumber *, NSData *> *g_results = nil;
static NSLock *g_resultsLock = nil;
static atomic_int_fast64_t g_nextHandle = 1;
static dispatch_queue_t g_eventKitQueue = nil;

static dispatch_queue_t eventKitSerialQueue(void) {
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    g_eventKitQueue = dispatch_queue_create("ai.xtwork.eventkit.serial", DISPATCH_QUEUE_SERIAL);
  });
  return g_eventKitQueue;
}

static void ensureResultStore(void) {
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    g_results = [NSMutableDictionary dictionary];
    g_resultsLock = [[NSLock alloc] init];
  });
}

static EKEventStore *eventStore(void) {
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    g_store = [[EKEventStore alloc] init];
  });
  return g_store;
}

static NSString *statusName(EKAuthorizationStatus status) {
  if (@available(macOS 14.0, *)) {
    switch (status) {
      case EKAuthorizationStatusFullAccess:
        return @"full-access";
      case EKAuthorizationStatusWriteOnly:
        return @"write-only";
      case EKAuthorizationStatusNotDetermined:
        return @"not-determined";
      case EKAuthorizationStatusDenied:
        return @"denied";
      case EKAuthorizationStatusRestricted:
        return @"restricted";
    }
    return @"unsupported";
  }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  switch (status) {
    case EKAuthorizationStatusAuthorized:
      return @"full-access";
    case EKAuthorizationStatusNotDetermined:
      return @"not-determined";
    case EKAuthorizationStatusDenied:
      return @"denied";
    case EKAuthorizationStatusRestricted:
      return @"restricted";
    default:
      return @"unsupported";
  }
#pragma clang diagnostic pop
}

static EKEntityType typeFor(NSString *entity) {
  return [entity isEqualToString:@"calendar"] ? EKEntityTypeEvent : EKEntityTypeReminder;
}

static NSString *sourceType(EKSourceType type) {
  switch (type) {
    case EKSourceTypeCalDAV:
      return @"caldav";
    case EKSourceTypeExchange:
      return @"exchange";
    case EKSourceTypeLocal:
      return @"local";
    case EKSourceTypeBirthdays:
      return @"birthdays";
    case EKSourceTypeMobileMe:
      return @"mobileme";
    case EKSourceTypeSubscribed:
      return @"subscribed";
    default:
      return @"unknown";
  }
}

static NSData *envelopeData(BOOL ok, id result, NSString *errorMessage) {
  NSDictionary *envelope = ok
    ? @{ @"ok": @YES, @"result": result ?: @{} }
    : @{ @"ok": @NO, @"error": errorMessage ?: @"EventKit request failed" };
  NSError *error = nil;
  NSData *data = [NSJSONSerialization dataWithJSONObject:envelope options:0 error:&error];
  if (data) return data;
  return [@"{\"ok\":false,\"error\":\"Failed to encode EventKit response\"}" dataUsingEncoding:NSUTF8StringEncoding];
}

static NSNumber *dictNumber(NSDictionary *payload, NSString *key) {
  id value = payload[key];
  return [value isKindOfClass:[NSNumber class]] ? value : nil;
}

static NSString *dictString(NSDictionary *payload, NSString *key) {
  id value = payload[key];
  return [value isKindOfClass:[NSString class]] ? value : nil;
}

static NSDate *dateFromMs(NSNumber *milliseconds) {
  return [NSDate dateWithTimeIntervalSince1970:milliseconds.doubleValue / 1000.0];
}

static NSNumber *msFromDate(NSDate *value) {
  return value ? @((long long)llround(value.timeIntervalSince1970 * 1000.0)) : nil;
}

static NSURL *identityURL(NSString *entity, NSString *identity) {
  return identity ? [NSURL URLWithString:[NSString stringWithFormat:@"proma://planning/%@/%@", entity, identity]] : nil;
}

static NSDictionary *itemResponse(EKCalendarItem *item) {
  return @{
    @"calendarItemIdentifier": item.calendarItemIdentifier ?: @"",
    @"calendarItemExternalIdentifier": item.calendarItemExternalIdentifier ?: @"",
  };
}

static NSString *promaIdentity(NSString *entity, EKCalendarItem *item) {
  NSString *prefix = [NSString stringWithFormat:@"proma://planning/%@/", entity];
  NSString *absolute = item.URL.absoluteString;
  if (![absolute hasPrefix:prefix]) return nil;
  NSString *identity = [absolute substringFromIndex:prefix.length];
  return [[NSUUID alloc] initWithUUIDString:identity] ? identity : nil;
}

static NSDictionary *itemDTO(NSString *entity, EKCalendarItem *item) {
  NSMutableDictionary *result = [@{
    @"calendarItemIdentifier": item.calendarItemIdentifier ?: @"",
    @"calendarItemExternalIdentifier": item.calendarItemExternalIdentifier ?: @"",
    @"title": item.title ?: @"",
    @"notes": item.notes ?: @"",
    @"lastModifiedAt": msFromDate(item.lastModifiedDate) ?: @0,
  } mutableCopy];
  NSString *identity = promaIdentity(entity, item);
  if (identity) result[@"promaIdentity"] = identity;
  if ([entity isEqualToString:@"calendar"]) {
    EKEvent *event = (EKEvent *)item;
    result[@"startAt"] = msFromDate(event.startDate) ?: @0;
    result[@"endAt"] = msFromDate(event.endDate) ?: @0;
    result[@"allDay"] = @(event.allDay);
    result[@"isRecurring"] = @(event.recurrenceRules.count > 0);
  } else {
    EKReminder *reminder = (EKReminder *)item;
    NSDate *due = reminder.dueDateComponents ? [[NSCalendar currentCalendar] dateFromComponents:reminder.dueDateComponents] : nil;
    if (due) result[@"dueAt"] = msFromDate(due);
    result[@"dueDateOnly"] = @(reminder.dueDateComponents && reminder.dueDateComponents.hour == NSDateComponentUndefined);
    result[@"priority"] = (reminder.priority >= 1 && reminder.priority <= 4) ? @"high" : reminder.priority >= 6 ? @"low" : @"medium";
    result[@"completed"] = @(reminder.completed);
    if (reminder.completionDate) result[@"completedAt"] = msFromDate(reminder.completionDate);
  }
  return result;
}

static EKCalendarItem *recoveredItem(NSString *entity, EKCalendar *target, NSDictionary *payload) {
  NSString *identity = dictString(payload, @"identity");
  NSURL *marker = identityURL(entity, identity);
  if (!marker) return nil;
  if ([entity isEqualToString:@"calendar"]) {
    NSNumber *anchorValue = dictNumber(payload, @"startAt");
    NSDate *anchor = dateFromMs(anchorValue ?: @([NSDate date].timeIntervalSince1970 * 1000.0));
    NSInteger before = anchorValue ? -1 : -3650;
    NSInteger after = anchorValue ? 2 : 3650;
    NSDate *start = [[NSCalendar currentCalendar] dateByAddingUnit:NSCalendarUnitDay value:before toDate:anchor options:0];
    NSDate *end = [[NSCalendar currentCalendar] dateByAddingUnit:NSCalendarUnitDay value:after toDate:anchor options:0];
    NSPredicate *predicate = [eventStore() predicateForEventsWithStartDate:start endDate:end calendars:@[target]];
    for (EKEvent *event in [eventStore() eventsMatchingPredicate:predicate]) {
      if ([event.URL isEqual:marker]) return event;
    }
  }
  return nil;
}

typedef void (^CompletionHandler)(NSData *responseData);

static void upsertItem(NSString *entity, NSDictionary *payload, NSArray<EKReminder *> *recoveredReminders, CompletionHandler done) {
  NSString *targetId = dictString(payload, @"targetId");
  NSString *title = dictString(payload, @"title");
  EKCalendar *target = targetId ? [eventStore() calendarWithIdentifier:targetId] : nil;
  if (!target || !target.allowsContentModifications || !title) {
    done(envelopeData(NO, nil, @"同步目标不可写或数据无效"));
    return;
  }
  NSString *identifier = dictString(payload, @"calendarItemIdentifier");
  EKCalendarItem *recovered = identifier
    ? nil
    : ([entity isEqualToString:@"reminder"] ? [recoveredReminders firstObject] : recoveredItem(entity, target, payload));
  NSError *error = nil;
  if ([entity isEqualToString:@"calendar"]) {
    EKEvent *event = identifier ? (EKEvent *)[eventStore() calendarItemWithIdentifier:identifier] : nil;
    if (event && ![event.calendar.calendarIdentifier isEqualToString:target.calendarIdentifier]) {
      done(envelopeData(NO, nil, @"系统项目已移出连接集合"));
      return;
    }
    if (!event && identifier && ![dictNumber(payload, @"allowRecreate") boolValue]) {
      done(envelopeData(NO, nil, @"系统日程已不存在；请选择保留小瞳 Work 后再重建"));
      return;
    }
    if (!event) event = (EKEvent *)recovered;
    if (!event) event = [EKEvent eventWithEventStore:eventStore()];
    NSNumber *startAt = dictNumber(payload, @"startAt");
    if (!startAt) {
      done(envelopeData(NO, nil, @"日程缺少开始时间"));
      return;
    }
    event.calendar = target;
    event.title = title;
    event.notes = dictString(payload, @"notes");
    if (!event.URL) event.URL = identityURL(entity, dictString(payload, @"identity"));
    event.startDate = dateFromMs(startAt);
    event.endDate = dateFromMs(dictNumber(payload, @"endAt") ?: @(startAt.doubleValue + 3600000.0));
    event.allDay = [dictNumber(payload, @"allDay") boolValue];
    if (![eventStore() saveEvent:event span:EKSpanThisEvent commit:YES error:&error]) {
      done(envelopeData(NO, nil, error.localizedDescription));
      return;
    }
    done(envelopeData(YES, itemResponse(event), nil));
    return;
  }

  EKReminder *reminder = identifier ? (EKReminder *)[eventStore() calendarItemWithIdentifier:identifier] : nil;
  if (reminder && ![reminder.calendar.calendarIdentifier isEqualToString:target.calendarIdentifier]) {
    done(envelopeData(NO, nil, @"系统项目已移出连接集合"));
    return;
  }
  if (!reminder && identifier && ![dictNumber(payload, @"allowRecreate") boolValue]) {
    done(envelopeData(NO, nil, @"系统提醒事项已不存在；请选择保留小瞳 Work 后再重建"));
    return;
  }
  if (!reminder) reminder = (EKReminder *)recovered;
  if (!reminder) reminder = [EKReminder reminderWithEventStore:eventStore()];
  reminder.calendar = target;
  reminder.title = title;
  reminder.notes = dictString(payload, @"notes");
  if (!reminder.URL) reminder.URL = identityURL(entity, dictString(payload, @"identity"));
  NSNumber *dueAt = dictNumber(payload, @"dueAt");
  if (dueAt) {
    NSDate *due = dateFromMs(dueAt);
    NSCalendarUnit units = [dictNumber(payload, @"dueDateOnly") boolValue]
      ? (NSCalendarUnitYear | NSCalendarUnitMonth | NSCalendarUnitDay)
      : (NSCalendarUnitYear | NSCalendarUnitMonth | NSCalendarUnitDay | NSCalendarUnitHour | NSCalendarUnitMinute | NSCalendarUnitSecond);
    NSDateComponents *components = [[NSCalendar currentCalendar] components:units fromDate:due];
    components.timeZone = NSTimeZone.localTimeZone;
    reminder.dueDateComponents = components;
  } else {
    reminder.dueDateComponents = nil;
  }
  NSString *priority = dictString(payload, @"priority") ?: @"medium";
  reminder.priority = [priority isEqualToString:@"high"] ? 1 : [priority isEqualToString:@"low"] ? 9 : 5;
  reminder.completed = [dictNumber(payload, @"completed") boolValue];
  NSNumber *completedAt = dictNumber(payload, @"completedAt");
  reminder.completionDate = reminder.completed && completedAt ? dateFromMs(completedAt) : nil;
  if (![eventStore() saveReminder:reminder commit:YES error:&error]) {
    done(envelopeData(NO, nil, error.localizedDescription));
    return;
  }
  done(envelopeData(YES, itemResponse(reminder), nil));
}

static void removeCalendarItem(NSString *entity, EKCalendarItem *item, CompletionHandler done) {
  NSError *error = nil;
  if (item) {
    BOOL ok = [entity isEqualToString:@"calendar"]
      ? [eventStore() removeEvent:(EKEvent *)item span:EKSpanThisEvent commit:YES error:&error]
      : [eventStore() removeReminder:(EKReminder *)item commit:YES error:&error];
    if (!ok) {
      done(envelopeData(NO, nil, error.localizedDescription));
      return;
    }
  }
  done(envelopeData(YES, @{}, nil));
}

static void executeCommand(NSString *command, NSString *entity, NSDictionary *payload, CompletionHandler done) {
  @autoreleasepool {
    if (!@available(macOS 13.5, *)) {
      done(envelopeData(YES, @{ @"entity": entity, @"status": @"unsupported" }, nil));
      return;
    }
    EKEntityType entityType = typeFor(entity);
    if ([command isEqualToString:@"authorizationStatus"]) {
      done(envelopeData(YES, @{
        @"entity": entity,
        @"status": statusName([EKEventStore authorizationStatusForEntityType:entityType]),
      }, nil));
      return;
    }
    if ([command isEqualToString:@"requestAccess"]) {
      if (NSApp) {
        [NSApp activateIgnoringOtherApps:YES];
      }
      void (^completion)(BOOL, NSError *) = ^(BOOL granted, NSError *error) {
        done(envelopeData(YES, @{
          @"entity": entity,
          @"status": statusName([EKEventStore authorizationStatusForEntityType:entityType]),
          @"granted": @(granted),
          @"error": error.localizedDescription ?: @"",
        }, nil));
      };
      if (@available(macOS 14.0, *)) {
        if ([entity isEqualToString:@"calendar"]) {
          [eventStore() requestFullAccessToEventsWithCompletion:completion];
        } else {
          [eventStore() requestFullAccessToRemindersWithCompletion:completion];
        }
      } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        [eventStore() requestAccessToEntityType:entityType completion:completion];
#pragma clang diagnostic pop
      }
      return;
    }
    if ([command isEqualToString:@"listWritableTargets"] || [command isEqualToString:@"listTargets"]) {
      if (![statusName([EKEventStore authorizationStatusForEntityType:entityType]) isEqualToString:@"full-access"]) {
        done(envelopeData(YES, @[], nil));
        return;
      }
      BOOL writableOnly = [command isEqualToString:@"listWritableTargets"];
      NSMutableArray *targets = [NSMutableArray array];
      for (EKCalendar *calendar in [eventStore() calendarsForEntityType:entityType]) {
        if ((!writableOnly || calendar.allowsContentModifications) && !calendar.isSubscribed) {
          [targets addObject:@{
            @"id": calendar.calendarIdentifier ?: @"",
            @"title": calendar.title ?: @"",
            @"sourceTitle": calendar.source.title ?: @"",
            @"sourceType": sourceType(calendar.source.sourceType),
            @"canWrite": @(calendar.allowsContentModifications),
            @"isCloudBacked": @((calendar.source.sourceType == EKSourceTypeCalDAV) || (calendar.source.sourceType == EKSourceTypeExchange) || (calendar.source.sourceType == EKSourceTypeMobileMe)),
          }];
        }
      }
      [targets sortUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) {
        return [[NSString stringWithFormat:@"%@%@", a[@"sourceTitle"], a[@"title"]]
          localizedStandardCompare:[NSString stringWithFormat:@"%@%@", b[@"sourceTitle"], b[@"title"]]];
      }];
      done(envelopeData(YES, targets, nil));
      return;
    }
    if ([command isEqualToString:@"listItems"]) {
      NSString *targetId = dictString(payload, @"targetId");
      EKCalendar *target = targetId.length > 0 ? [eventStore() calendarWithIdentifier:targetId] : nil;
      if (!target) {
        done(envelopeData(NO, nil, @"未找到已连接的系统集合"));
        return;
      }
      NSArray *identifiers = [payload[@"calendarItemIdentifiers"] isKindOfClass:[NSArray class]] ? payload[@"calendarItemIdentifiers"] : nil;
      if (identifiers) {
        NSMutableArray *items = [NSMutableArray array];
        for (id identifierValue in identifiers) {
          if (![identifierValue isKindOfClass:[NSString class]]) continue;
          EKCalendarItem *item = [eventStore() calendarItemWithIdentifier:identifierValue];
          if (item && [item.calendar.calendarIdentifier isEqualToString:target.calendarIdentifier]) {
            [items addObject:itemDTO(entity, item)];
          }
        }
        done(envelopeData(YES, items, nil));
        return;
      }
      if ([entity isEqualToString:@"calendar"]) {
        NSNumber *fromValue = dictNumber(payload, @"from");
        NSNumber *toValue = dictNumber(payload, @"to");
        if (!fromValue || !toValue) {
          done(envelopeData(NO, nil, @"日程读取缺少时间范围"));
          return;
        }
        NSPredicate *predicate = [eventStore() predicateForEventsWithStartDate:dateFromMs(fromValue) endDate:dateFromMs(toValue) calendars:@[target]];
        NSMutableArray *items = [NSMutableArray array];
        for (EKEvent *event in [eventStore() eventsMatchingPredicate:predicate]) {
          [items addObject:itemDTO(entity, event)];
        }
        done(envelopeData(YES, items, nil));
        return;
      }
      NSPredicate *predicate = [eventStore() predicateForRemindersInCalendars:@[target]];
      [eventStore() fetchRemindersMatchingPredicate:predicate completion:^(NSArray<EKReminder *> *reminders) {
        NSMutableArray *items = [NSMutableArray array];
        for (EKReminder *reminder in reminders) {
          [items addObject:itemDTO(entity, reminder)];
        }
        done(envelopeData(YES, items, nil));
      }];
      return;
    }
    if ([command isEqualToString:@"remove"]) {
      NSString *targetId = dictString(payload, @"targetId");
      EKCalendar *target = targetId.length > 0 ? [eventStore() calendarWithIdentifier:targetId] : nil;
      if (!target) {
        done(envelopeData(NO, nil, @"未找到同步目标，拒绝删除系统项目"));
        return;
      }
      NSString *identifier = dictString(payload, @"calendarItemIdentifier");
      EKCalendarItem *item = identifier.length > 0 ? [eventStore() calendarItemWithIdentifier:identifier] : nil;
      if (item && ![item.calendar.calendarIdentifier isEqualToString:target.calendarIdentifier]) {
        item = nil;
      }
      if (item || !dictString(payload, @"identity")) {
        removeCalendarItem(entity, item, done);
        return;
      }
      if ([entity isEqualToString:@"calendar"]) {
        removeCalendarItem(entity, recoveredItem(entity, target, payload), done);
        return;
      }
      NSPredicate *predicate = [eventStore() predicateForRemindersInCalendars:@[target]];
      [eventStore() fetchRemindersMatchingPredicate:predicate completion:^(NSArray<EKReminder *> *reminders) {
        NSURL *marker = identityURL(entity, dictString(payload, @"identity"));
        EKReminder *match = nil;
        for (EKReminder *reminder in reminders) {
          if ([reminder.URL isEqual:marker]) {
            match = reminder;
            break;
          }
        }
        removeCalendarItem(entity, match, done);
      }];
      return;
    }
    if ([command isEqualToString:@"upsert"] && [entity isEqualToString:@"reminder"] && !dictString(payload, @"calendarItemIdentifier") && dictString(payload, @"identity")) {
      NSString *targetId = dictString(payload, @"targetId");
      EKCalendar *target = targetId.length > 0 ? [eventStore() calendarWithIdentifier:targetId] : nil;
      if (!target) {
        done(envelopeData(NO, nil, @"同步目标不可写或数据无效"));
        return;
      }
      NSPredicate *predicate = [eventStore() predicateForRemindersInCalendars:@[target]];
      [eventStore() fetchRemindersMatchingPredicate:predicate completion:^(NSArray<EKReminder *> *reminders) {
        NSURL *marker = identityURL(entity, dictString(payload, @"identity"));
        NSMutableArray *matches = [NSMutableArray array];
        for (EKReminder *reminder in reminders) {
          if ([reminder.URL isEqual:marker]) [matches addObject:reminder];
        }
        upsertItem(entity, payload, matches, done);
      }];
      return;
    }
    if ([command isEqualToString:@"upsert"]) {
      upsertItem(entity, payload, @[], done);
      return;
    }
    done(envelopeData(NO, nil, @"unsupported command"));
  }
}

static int64_t storeResultData(NSData *data) {
  ensureResultStore();
  int64_t handle = atomic_fetch_add(&g_nextHandle, 1);
  [g_resultsLock lock];
  g_results[@(handle)] = data ?: [NSData data];
  [g_resultsLock unlock];
  return handle;
}

__attribute__((visibility("default")))
int64_t xtwork_eventkit_exec(const char *commandCStr, const char *entityCStr, const char *payloadCStr) {
  @autoreleasepool {
    NSString *command = commandCStr ? [NSString stringWithUTF8String:commandCStr] : @"";
    NSString *entity = entityCStr ? [NSString stringWithUTF8String:entityCStr] : @"calendar";
    NSString *payloadText = payloadCStr ? [NSString stringWithUTF8String:payloadCStr] : @"{}";
    NSError *error = nil;
    id parsed = [NSJSONSerialization JSONObjectWithData:[payloadText dataUsingEncoding:NSUTF8StringEncoding] options:0 error:&error];
    NSDictionary *payload = [parsed isKindOfClass:[NSDictionary class]] ? (NSDictionary *)parsed : @{};

    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block NSData *resultData = nil;
    __block BOOL finished = NO;
    NSLock *doneLock = [[NSLock alloc] init];

    CompletionHandler finish = ^(NSData *data) {
      [doneLock lock];
      if (!finished) {
        finished = YES;
        resultData = data;
        dispatch_semaphore_signal(sem);
      }
      [doneLock unlock];
    };

    dispatch_async(eventKitSerialQueue(), ^{
      executeCommand(command, entity, payload, finish);
    });

    long waitResult = dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(15 * NSEC_PER_SEC)));
    if (waitResult != 0) {
      finish(envelopeData(NO, nil, @"EventKit 请求超时"));
    }
    return storeResultData(resultData);
  }
}

__attribute__((visibility("default")))
int32_t xtwork_eventkit_result_len(int64_t handle) {
  ensureResultStore();
  [g_resultsLock lock];
  NSData *data = g_results[@(handle)];
  int32_t len = data ? (int32_t)data.length : 0;
  [g_resultsLock unlock];
  return len;
}

__attribute__((visibility("default")))
int32_t xtwork_eventkit_result_copy(int64_t handle, void *dst, int32_t cap) {
  ensureResultStore();
  if (!dst || cap <= 0) return 0;
  [g_resultsLock lock];
  NSData *data = g_results[@(handle)];
  int32_t toCopy = 0;
  if (data) {
    toCopy = (int32_t)data.length < cap ? (int32_t)data.length : cap;
    if (toCopy > 0) {
      memcpy(dst, data.bytes, (size_t)toCopy);
    }
  }
  [g_resultsLock unlock];
  return toCopy;
}

__attribute__((visibility("default")))
void xtwork_eventkit_result_free(int64_t handle) {
  ensureResultStore();
  [g_resultsLock lock];
  [g_results removeObjectForKey:@(handle)];
  [g_resultsLock unlock];
}

__attribute__((visibility("default")))
int32_t xtwork_eventkit_open_privacy_settings(const char *entityCStr) {
  @autoreleasepool {
    NSString *entity = entityCStr ? [NSString stringWithUTF8String:entityCStr] : @"calendar";
    NSString *urlString = [entity isEqualToString:@"reminder"]
      ? @"x-apple.systempreferences:com.apple.preference.security?Privacy_Reminders"
      : @"x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars";
    NSURL *url = [NSURL URLWithString:urlString];
    if (!url) return 0;
    __block BOOL opened = NO;
    void (^work)(void) = ^{
      opened = [[NSWorkspace sharedWorkspace] openURL:url];
    };
    if (NSApp != nil && NSApp.isRunning && ![NSThread isMainThread]) {
      dispatch_sync(dispatch_get_main_queue(), work);
    } else {
      work();
    }
    return opened ? 1 : 0;
  }
}

__attribute__((visibility("default")))
int32_t xtwork_eventkit_subscribe_changes(xtwork_eventkit_change_cb cb) {
  @autoreleasepool {
    atomic_store(&g_changeCallback, (uintptr_t)cb);
    dispatch_async(eventKitSerialQueue(), ^{
      if (g_changeObserver) {
        [[NSNotificationCenter defaultCenter] removeObserver:g_changeObserver];
        g_changeObserver = nil;
      }
      if (atomic_load(&g_changeCallback) == 0) return;
      g_changeObserver = [[NSNotificationCenter defaultCenter]
        addObserverForName:EKEventStoreChangedNotification
        object:eventStore()
        queue:nil
        usingBlock:^(__unused NSNotification *note) {
          xtwork_eventkit_change_cb callback = (xtwork_eventkit_change_cb)atomic_load(&g_changeCallback);
          if (callback) callback();
        }];
    });
    return 1;
  }
}
