import { utilitiesResolvers } from './utilities'
import { sessionsResolvers } from './sessions'
import { usersResolvers } from './users'
import { contactsResolvers } from './contacts'
import { organizationsResolvers } from './organizations'
import { quotaResolvers } from './quota'
import { telemetryResolvers } from './telemetry'

export const additionalResolvers = {
  Query: {
    ...utilitiesResolvers.Query,
    ...sessionsResolvers.Query,
    ...usersResolvers.Query,
    ...contactsResolvers.Query,
    ...organizationsResolvers.Query,
    ...quotaResolvers.Query,
    ...telemetryResolvers.Query,
  },
  Mutation: {
    ...sessionsResolvers.Mutation,
    ...usersResolvers.Mutation,
  },
  Organization: {
    ...organizationsResolvers.Organization,
  },
  Project: {
    ...organizationsResolvers.Project,
  },
  ConsumerProject: {
    ...organizationsResolvers.ConsumerProject,
  },
}
