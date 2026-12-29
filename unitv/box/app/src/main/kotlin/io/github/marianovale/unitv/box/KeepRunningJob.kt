package io.github.marianovale.unitv.box

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import java.util.concurrent.TimeUnit

// The last resort to bring the remote back when no broadcast did, or when the
// box closed it: Android runs this every 15 minutes, also after a reboot.
class KeepRunningJob : JobService() {
    override fun onStartJob(params: JobParameters): Boolean {
        RemoteService.startInBackground(this, "sozinho, na verificação de 15 em 15 minutos")
        return false
    }

    override fun onStopJob(params: JobParameters) = false

    companion object {
        private const val ID = 1

        fun schedule(context: Context) {
            val scheduler = context.getSystemService(JobScheduler::class.java)
            if (scheduler.getPendingJob(ID) != null) return
            scheduler.schedule(
                JobInfo.Builder(ID, ComponentName(context, KeepRunningJob::class.java))
                    .setPeriodic(TimeUnit.MINUTES.toMillis(15))
                    .setPersisted(true)
                    .build(),
            )
        }
    }
}
